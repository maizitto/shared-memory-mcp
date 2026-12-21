import CryptoKit
import Foundation
import LocalAuthentication
import Security

// Secure Enclave ES256 signer for receipt attestation, with user presence bound to what is signed.
//
// Layer 1 (StudioKeychainSigner): Secure Enclave key creation/lookup, JWK export, DER -> P1363 conversion.
//   Keys are tagged "org.shared-memory-mcp.attestation.<name>" (E7); the former "it.masitto.…" tag is read-only legacy.
//   The P-256 private key is created inside the Secure Enclave, is never exportable, and every signature needs
//   Touch ID (biometryCurrentSet). Output matches WebCrypto ES256: raw 64-byte r||s as unpadded base64url.
// Layer 2 (StudioPresenceSigner): two-phase "what you see is what you sign".
//   authorize(P, D)  phases, in this order and never reordered: (1) input checks (size, digest, strict JSON, duplicates);
//     (2) resolve the signing key ONCE (non-interactive, no prompt) and derive key_fingerprint from that very key;
//     (3) presence prompt built ONLY from the hash-verified payload; (4) only then start the expiry clock and store the
//     authorization (which keeps the resolved key). A key that cannot be resolved, or whose public key is not a valid
//     uncompressed P-256 point, fails in phase 2 with SIGNING_FAILED and NO prompt is shown.
//   sign(auth, R, E) verifies P -> D -> R -> chain_hash -> E and signs sha256hex(E) with the key resolved in authorize
//     (no second lookup) and the same authenticated LAContext, so a single Touch ID prompt covers the displayed text
//     and the signature. The signature is also verified against the fingerprinted public key before it is returned.
// Layer 3 (StudioPresenceProtocol): JSON-lines contract "shared-memory-presence-signer-v1" as a plain function.
//   There is no top-level code and no @main here; this file is compiled into the app with the other app files.

// MARK: - Layer 1

enum StudioKeychainSignerError: Error {
    case accessControl
    case keyCreation
    case keyNotFound
    case publicKey
    case signature
    case invalidChainHash
    case invalidDER
    case userCancelled
    case interactionNotAllowed
    case ambiguousTag      // E7: keys exist under BOTH the current and the legacy tag for the same name
    case keyExists         // E7: createKey refused because a key with that name already exists (current or legacy tag)
}

// MARK: - E7: Keychain tag selection (pure logic, separate from the real Keychain calls)

/// Outcome of one Keychain lookup, already classified. `Key` is SecKey in production and any value in tests.
enum StudioKeyLookup<Key> {
    case found(Key)
    case notFound
    case failed(StudioKeychainSignerError)
}

/// Result of the tag selection: the key and whether it was found under the legacy tag.
struct StudioKeySelection<Key> {
    let key: Key
    let usedLegacyTag: Bool
}

enum StudioKeyStatusClass: Equatable {
    case success
    case notFound
    case failure(StudioKeychainSignerError)
}

extension StudioKeychainSignerError: Equatable {}

enum StudioKeyTagPolicy {
    /// Neutral tag prefix for every NEW key.
    static let currentPrefix = "org.shared-memory-mcp.attestation."
    /// Former prefix. Read-only: keys created by earlier builds are still found, nothing is ever created, renamed or deleted under it.
    static let legacyPrefix = "it.masitto.shared-memory.attestation."

    /// Classifies an OSStatus from SecItemCopyMatching. Only errSecItemNotFound means "absent": any other failure
    /// (cancel, interaction not allowed, missing entitlement, ...) is an error, never a reason to try another tag.
    static func classify(status: OSStatus) -> StudioKeyStatusClass {
        if status == errSecSuccess { return .success }
        if status == errSecItemNotFound { return .notFound }
        if status == errSecUserCanceled { return .failure(.userCancelled) }
        if status == errSecInteractionNotAllowed { return .failure(.interactionNotAllowed) }
        return .failure(.keyNotFound)
    }

    /// Number of keys found under ONE exact tag: 0 -> absent, 1 -> usable, more than one -> ambiguousTag (never pick one).
    static func classify(matchCount: Int) -> StudioKeyStatusClass {
        if matchCount == 1 { return .success }
        if matchCount == 0 { return .notFound }
        return .failure(.ambiguousTag)
    }

    /// Selection rules for loadKey. Both tags are always probed (existence only) so that ambiguity cannot go unnoticed,
    /// but the legacy key is USED only when no key exists under the current tag.
    ///   any failed lookup             -> that error (fail closed: absence cannot be proven)
    ///   current found, legacy found   -> ambiguousTag (no implicit choice)
    ///   current found, legacy absent  -> current
    ///   current absent, legacy found  -> legacy
    ///   both absent                   -> keyNotFound
    /// There is never a fallback to a key stored under a different name: each lookup is an exact tag match.
    static func select<Key>(current: StudioKeyLookup<Key>, legacy: StudioKeyLookup<Key>) throws -> StudioKeySelection<Key> {
        if case .failed(let error) = current { throw error }
        if case .failed(let error) = legacy { throw error }
        switch (current, legacy) {
        case (.found, .found): throw StudioKeychainSignerError.ambiguousTag
        case (.found(let key), .notFound): return StudioKeySelection(key: key, usedLegacyTag: false)
        case (.notFound, .found(let key)): return StudioKeySelection(key: key, usedLegacyTag: true)
        default: throw StudioKeychainSignerError.keyNotFound
        }
    }

    /// createKey precondition: nothing may exist under either tag, otherwise a later loadKey would be ambiguous.
    static func requireNoExistingKey<Key>(current: StudioKeyLookup<Key>, legacy: StudioKeyLookup<Key>) throws {
        if case .failed(let error) = current { throw error }
        if case .failed(let error) = legacy { throw error }
        if case .found = current { throw StudioKeychainSignerError.keyExists }
        if case .found = legacy { throw StudioKeychainSignerError.keyExists }
    }
}

enum StudioKeychainSigner {
    /// Tag prefix used for every key created from now on (E7). Legacy keys are only looked up, see StudioKeyTagPolicy.
    static let tagPrefix = StudioKeyTagPolicy.currentPrefix

    private static func tag(_ name: String) -> Data { Data((StudioKeyTagPolicy.currentPrefix + name).utf8) }
    private static func legacyTag(_ name: String) -> Data { Data((StudioKeyTagPolicy.legacyPrefix + name).utf8) }

    static func base64url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Creates a Secure Enclave key under the NEW tag only. Fails when biometrics are unavailable or no biometric is enrolled,
    /// and when a key with this name already exists under the current or the legacy tag (it would make loadKey ambiguous).
    static func createKey(name: String) throws -> SecKey {
        let probe = LAContext()
        probe.interactionNotAllowed = true
        try StudioKeyTagPolicy.requireNoExistingKey(current: lookup(tag: tag(name), context: probe), legacy: lookup(tag: legacyTag(name), context: probe))
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &accessError
        ) else { throw StudioKeychainSignerError.accessControl }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag(name),
                kSecAttrAccessControl as String: access
            ] as [String: Any]
        ]
        #if SE_REHEARSAL
        // Keep the noninteractive collision probe distinct from provisioning.
        // Only this operator-initiated test may interact during creation.
        let provisioning = LAContext()
        provisioning.interactionNotAllowed = false
        provisioning.localizedReason = "Memory Studio: crea la chiave temporanea di collaudo"
        defer { provisioning.invalidate() }
        var creationAttributes = attributes
        creationAttributes[kSecUseAuthenticationContext as String] = provisioning
        #else
        let creationAttributes = attributes
        #endif
        var createError: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(creationAttributes as CFDictionary, &createError) else {
            #if SE_REHEARSAL
            // Never print the localized description or userInfo: these may include key attributes.
            if let error = createError?.takeRetainedValue() {
                fputs("SecKeyCreateRandomKey: \(CFErrorGetDomain(error) as String) \(CFErrorGetCode(error))\n", stderr)
                if let cause = (error as Error as NSError).userInfo[NSUnderlyingErrorKey] as? NSError {
                    fputs("Underlying: \(cause.domain) \(cause.code)\n", stderr)
                }
            }
            #else
            createError?.release()
            #endif
            throw StudioKeychainSignerError.keyCreation
        }
        return key
    }

    /// One exact-tag Keychain lookup, classified. Real Keychain call: never executed by the mock tests.
    /// kSecMatchLimitAll: Keychain does not enforce unique application tags, so more than one key under the same tag
    /// is reported as ambiguous instead of letting kSecMatchLimitOne pick one implicitly.
    private static func lookup(tag: Data, context: LAContext) -> StudioKeyLookup<SecKey> {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecUseAuthenticationContext as String: context
        ]
        var item: CFTypeRef?
        switch StudioKeyTagPolicy.classify(status: SecItemCopyMatching(query as CFDictionary, &item)) {
        case .notFound: return .notFound
        case .failure(let error): return .failed(error)
        case .success:
            guard let found = item, CFGetTypeID(found) == CFArrayGetTypeID() else { return .failed(.keyNotFound) }
            let refs = (found as! [Any]).filter { CFGetTypeID($0 as CFTypeRef) == SecKeyGetTypeID() }
            if refs.count != (found as! [Any]).count { return .failed(.keyNotFound) }
            switch StudioKeyTagPolicy.classify(matchCount: refs.count) {
            case .notFound: return .notFound
            case .failure(let error): return .failed(error)
            case .success: return .found(unsafeDowncast(refs[0] as AnyObject, to: SecKey.self))
            }
        }
    }

    /// Looks the key up with the given (already authenticated) context, so no second prompt is needed.
    /// Selection between the new and the legacy tag follows StudioKeyTagPolicy.select (no implicit choice on ambiguity).
    static func loadKey(name: String, context: LAContext = LAContext()) throws -> SecKey {
        try StudioKeyTagPolicy.select(current: lookup(tag: tag(name), context: context), legacy: lookup(tag: legacyTag(name), context: context)).key
    }

    /// Public key as a JWK ({kty, crv, x, y}), ready for `registerOwnerKey`.
    static func publicJWK(for key: SecKey) throws -> [String: String] {
        guard let publicKey = SecKeyCopyPublicKey(key),
              let external = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
              external.count == 65, external.first == 0x04 else { throw StudioKeychainSignerError.publicKey }
        return ["kty": "EC", "crv": "P-256",
                "x": base64url(external.subdata(in: 1..<33)),
                "y": base64url(external.subdata(in: 33..<65))]
    }

    /// ECDSA P-256 / SHA-256 over `message`; returns the X9.62 DER signature. Cancel and interaction errors keep their identity.
    static func signMessageDER(_ message: Data, key: SecKey) throws -> Data {
        var error: Unmanaged<CFError>?
        guard let der = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, message as CFData, &error) as Data? else {
            let code = error.map { CFErrorGetCode($0.takeRetainedValue()) } ?? 0
            if code == Int(errSecUserCanceled) { throw StudioKeychainSignerError.userCancelled }
            if code == Int(errSecInteractionNotAllowed) { throw StudioKeychainSignerError.interactionNotAllowed }
            throw StudioKeychainSignerError.signature
        }
        return der
    }

    /// Signs the chain hash text with Touch ID and returns the raw 64-byte P1363 signature as base64url.
    static func sign(chainHash: String, key: SecKey) throws -> String {
        guard chainHash.utf8.count == 64, chainHash.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }) else {
            throw StudioKeychainSignerError.invalidChainHash
        }
        return base64url(try rawSignature(fromDER: try signMessageDER(Data(chainHash.utf8), key: key)))
    }

    /// Strict DER SEQUENCE { INTEGER r, INTEGER s } -> r||s, each left-padded to 32 bytes.
    /// Rejects long-form lengths (a P-256 signature is at most 72 bytes), non-minimal or negative integers, zero r/s,
    /// integers wider than 32 bytes and any trailing data.
    static func rawSignature(fromDER der: Data) throws -> Data {
        let bytes = [UInt8](der)
        var index = 0
        func length() throws -> Int {
            guard index < bytes.count else { throw StudioKeychainSignerError.invalidDER }
            let first = Int(bytes[index]); index += 1
            guard first < 0x80 else { throw StudioKeychainSignerError.invalidDER }
            return first
        }
        func integer() throws -> [UInt8] {
            guard index < bytes.count, bytes[index] == 0x02 else { throw StudioKeychainSignerError.invalidDER }
            index += 1
            let size = try length()
            guard size > 0, size <= 33, index + size <= bytes.count else { throw StudioKeychainSignerError.invalidDER }
            let value = Array(bytes[index..<(index + size)])
            index += size
            guard value[0] & 0x80 == 0 else { throw StudioKeychainSignerError.invalidDER }            // negative
            if value.count > 1, value[0] == 0, value[1] & 0x80 == 0 { throw StudioKeychainSignerError.invalidDER } // not minimal
            let trimmed = value.first == 0 ? Array(value.dropFirst()) : value
            guard !trimmed.isEmpty, trimmed.count <= 32 else { throw StudioKeychainSignerError.invalidDER } // zero or too wide
            return [UInt8](repeating: 0, count: 32 - trimmed.count) + trimmed
        }
        guard !bytes.isEmpty, bytes[0] == 0x30 else { throw StudioKeychainSignerError.invalidDER }
        index = 1
        let total = try length()
        guard index + total == bytes.count else { throw StudioKeychainSignerError.invalidDER }
        let r = try integer(), s = try integer()
        guard index == bytes.count else { throw StudioKeychainSignerError.invalidDER }
        return Data(r + s)
    }
}

// MARK: - Layer 2: errors, abstractions, signer

enum StudioPresenceCode: String {
    case invalidRequest = "INVALID_REQUEST"
    case inputTooLarge = "INPUT_TOO_LARGE"
    case digestMismatch = "DIGEST_MISMATCH"
    case receiptMismatch = "RECEIPT_MISMATCH"
    case chainHashMismatch = "CHAIN_HASH_MISMATCH"
    case envelopeMismatch = "ENVELOPE_MISMATCH"
    case authExpired = "AUTH_EXPIRED"
    case authReused = "AUTH_REUSED"
    case userCancelled = "USER_CANCELLED"
    case presenceUnavailable = "PRESENCE_UNAVAILABLE"
    case signingFailed = "SIGNING_FAILED"
}

struct StudioPresenceError: Error, Equatable {
    let code: StudioPresenceCode
    init(_ code: StudioPresenceCode) { self.code = code }
}

/// Opaque proof of one successful presence check (in production it wraps the authenticated LAContext).
protocol StudioPresenceSession: AnyObject {
    func invalidate()
}

/// Two steps so the key can be resolved on the SAME context before the prompt:
///  - makeSession(): creates the session (production: a fresh, not yet evaluated LAContext). Never shows a prompt.
///  - confirm(_:reason:): asks the user to prove presence on that session, showing `reason`.
///    Throws StudioPresenceError (USER_CANCELLED / PRESENCE_UNAVAILABLE).
protocol StudioPresenceEvaluator {
    func makeSession() -> StudioPresenceSession
    func confirm(_ session: StudioPresenceSession, reason: String) throws
}

/// The one key an authorization is bound to. It is resolved once in authorize; sign reuses this very object.
protocol StudioPresenceResolvedKey {
    /// ANSI X9.63 uncompressed public point: 65 bytes, 0x04 || X || Y. Public data only.
    var publicKeyX963: Data { get }
    /// ES256 over `message` (the UTF-8 digest text); returns an X9.62 DER signature to convert.
    func signDER(message: Data, session: StudioPresenceSession) throws -> Data
}

/// Resolves the signing key. Called exactly once per authorize, BEFORE the presence prompt, without any interaction.
protocol StudioPresenceSigningKey {
    func resolve(session: StudioPresenceSession) throws -> StudioPresenceResolvedKey
}

struct StudioPresenceAuthorization: Equatable {
    let id: String
    let digestPrefix: String
    /// Real expiry, always a whole millisecond: sign rejects when now >= expiresAt (see StudioPresenceExpiry).
    let expiresAt: Date
    let expiresAtMs: Int
    let keyFingerprint: String
    let reason: String
}

struct StudioPresenceSignature: Equatable {
    let signature: String        // 86 chars base64url, raw P1363 r||s
    let signatureDigest: String  // 64 lowercase hex = sha256hex(envelope text)
}

enum StudioPresenceLimits {
    static let maxProposalBytes = 64 * 1024
    static let maxReceiptBytes = 4 * 1024
    static let maxEnvelopeBytes = 4 * 1024
    static let defaultTTL: TimeInterval = 120
    static let reasonContentLimit = 160
    static let reasonIdLimit = 64
}

/// Expiry rule (P2). The authorization expiry is a whole epoch millisecond E (`expires_at_ms`), computed as
/// floor((t_presence_confirmed + ttl) * 1000) AFTER the presence was confirmed. It is never later than the instant
/// the sign check uses, because that check is the same integer: sign refuses when floor(now_ms) >= E (so at E exactly
/// and after, accepts at E-1). The value reported to the caller IS the value enforced.
enum StudioPresenceExpiry {
    /// Whole epoch ms, rounded down. The time is first rounded to the nearest microsecond so that a Date built from a whole
    /// millisecond (Double division) never maps back to the previous millisecond; the added error is below 0.5 microsecond.
    static func ms(_ date: Date) -> Int {
        let micros = Int((date.timeIntervalSince1970 * 1_000_000).rounded())
        return micros >= 0 ? micros / 1000 : -((-micros + 999) / 1000)
    }
    static func date(ms: Int) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000) }
    static func isExpired(nowMs: Int, expiresAtMs: Int) -> Bool { nowMs >= expiresAtMs }
}

/// Key fingerprint (P1): SHA-256 lowercase hex of the UTF-8 bytes of JSON.stringify({crv:"P-256",kty:"EC",x,y}),
/// keys in exactly that order, x/y unpadded base64url of the 32-byte coordinates (same as publicKeyFingerprint in JS).
enum StudioKeyFingerprint {
    /// nil unless `x963` is a valid uncompressed P-256 point (65 bytes, 0x04 prefix, on the curve).
    static func of(x963: Data) -> String? {
        guard x963.count == 65, x963.first == 0x04, (try? P256.Signing.PublicKey(x963Representation: x963)) != nil else { return nil }
        let x = StudioKeychainSigner.base64url(x963.subdata(in: 1..<33)), y = StudioKeychainSigner.base64url(x963.subdata(in: 33..<65))
        let json = "{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\"\(x)\",\"y\":\"\(y)\"}"
        return StudioPresenceText.sha256Hex(Data(json.utf8))
    }
}

enum StudioPresenceText {
    private static let hexChars = Array("0123456789abcdef".utf8)

    static func sha256Hex(_ data: Data) -> String {
        var out = [UInt8](); out.reserveCapacity(64)
        for byte in SHA256.hash(data: data) { out.append(hexChars[Int(byte >> 4)]); out.append(hexChars[Int(byte & 15)]) }
        return String(decoding: out, as: UTF8.self)
    }

    static func isHex64(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }

    /// Removes control/format (bidi, zero-width, BOM)/separator/private-use/unassigned scalars, turns tab/newline/space
    /// separators into one space, collapses runs of spaces, trims and truncates by Character count with an ellipsis.
    static func sanitize(_ text: String, limit: Int) -> String {
        var scalars = String.UnicodeScalarView()
        var pendingSpace = false
        var kept = 0
        for scalar in text.unicodeScalars {
            if kept >= limit * 4 { break }            // bound work and combining-mark floods
            let isWhitespace = scalar == " " || scalar == "\t" || scalar == "\n" || scalar == "\r" || scalar.properties.generalCategory == .spaceSeparator
            if isWhitespace { pendingSpace = true; continue }
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .surrogate, .unassigned: continue
            default: break
            }
            if pendingSpace && !scalars.isEmpty { scalars.append(" ") }
            pendingSpace = false
            scalars.append(scalar)
            kept += 1
        }
        let clean = String(scalars)
        guard clean.count > limit else { return clean }
        return String(clean.prefix(max(0, limit - 1))) + "…"
    }
}

// MARK: - Strict JSON scanner

struct StudioStrictJSONError: Error, Equatable {
    let reason: String
}

/// Strict RFC 8259 validator that also rejects duplicate object keys. JSONSerialization accepts duplicates silently
/// (last one wins), so this runs on the exact bytes BEFORE any parse. Rules:
///  - one JSON value, no trailing data; only space, \t, \n, \r as whitespace; a BOM or any other byte is invalid;
///  - strings: raw bytes < 0x20 (including NUL) are invalid; only the escapes \" \\ \/ \b \f \n \r \t \uXXXX; raw UTF-8 must be well formed;
///  - \u escapes: a high surrogate must be followed by an escaped low surrogate (pair -> one scalar); a lone high or
///    lone low surrogate is rejected, in keys and in values (Swift cannot represent it);
///  - \u0000 is accepted in values (JSON.stringify can emit it) and rejected in keys;
///  - numbers follow the JSON grammar (no leading zeros, no "+", no ".5", no "1."); the token "-0" is rejected;
///  - keys are compared AFTER unescaping, in every object at any nesting level: "fact_id" == "fact\u005fid",
///    "a/b" == "a\/b", "\ud83d\ude00" == the raw emoji. The comparison uses Swift String equality, i.e. it also treats
///    canonically equivalent Unicode (é vs e + U+0301) as the same key, because the later parse builds a Swift dictionary;
///  - more than maxDepth (32) nested containers is rejected.
enum StudioStrictJSON {
    static let maxDepth = 32

    static func validate(_ text: String) throws { try validate(Array(text.utf8)) }

    static func validate(_ data: Data) throws { try validate([UInt8](data)) }

    static func validate(_ bytes: [UInt8]) throws {
        var scanner = Scanner(bytes: bytes)
        scanner.skipWhitespace()
        try scanner.value(depth: 0)
        scanner.skipWhitespace()
        guard scanner.index == bytes.count else { throw scanner.error("trailing data") }
    }

    private struct Scanner {
        let bytes: [UInt8]
        var index = 0
        init(bytes: [UInt8]) { self.bytes = bytes }

        func error(_ reason: String) -> StudioStrictJSONError { StudioStrictJSONError(reason: "\(reason) at byte \(index)") }

        mutating func skipWhitespace() {
            while index < bytes.count, bytes[index] == 0x20 || bytes[index] == 0x0A || bytes[index] == 0x0D || bytes[index] == 0x09 { index += 1 }
        }

        mutating func value(depth: Int) throws {
            guard depth < StudioStrictJSON.maxDepth else { throw error("nesting too deep") }
            guard index < bytes.count else { throw error("unexpected end") }
            switch bytes[index] {
            case 0x7B: try object(depth: depth)
            case 0x5B: try array(depth: depth)
            case 0x22: _ = try string(isKey: false)
            case 0x74: try literal("true")
            case 0x66: try literal("false")
            case 0x6E: try literal("null")
            case 0x2D, 0x30...0x39: try number()
            default: throw error("unexpected byte")
            }
        }

        mutating func literal(_ word: String) throws {
            let expected = Array(word.utf8)
            guard index + expected.count <= bytes.count, Array(bytes[index..<(index + expected.count)]) == expected else { throw error("bad literal") }
            index += expected.count
        }

        mutating func object(depth: Int) throws {
            index += 1
            skipWhitespace()
            guard index < bytes.count else { throw error("unterminated object") }
            if bytes[index] == 0x7D { index += 1; return }
            var keys = Set<String>()
            while true {
                skipWhitespace()
                guard index < bytes.count, bytes[index] == 0x22 else { throw error("object key expected") }
                let key = try string(isKey: true)
                guard keys.insert(key).inserted else { throw error("duplicate key") }
                skipWhitespace()
                guard index < bytes.count, bytes[index] == 0x3A else { throw error("colon expected") }
                index += 1
                skipWhitespace()
                try value(depth: depth + 1)
                skipWhitespace()
                guard index < bytes.count else { throw error("unterminated object") }
                if bytes[index] == 0x2C { index += 1; continue }
                if bytes[index] == 0x7D { index += 1; return }
                throw error("comma or brace expected")
            }
        }

        mutating func array(depth: Int) throws {
            index += 1
            skipWhitespace()
            guard index < bytes.count else { throw error("unterminated array") }
            if bytes[index] == 0x5D { index += 1; return }
            while true {
                skipWhitespace()
                try value(depth: depth + 1)
                skipWhitespace()
                guard index < bytes.count else { throw error("unterminated array") }
                if bytes[index] == 0x2C { index += 1; continue }
                if bytes[index] == 0x5D { index += 1; return }
                throw error("comma or bracket expected")
            }
        }

        mutating func hex4() throws -> UInt32 {
            guard index + 4 <= bytes.count else { throw error("short \\u escape") }
            var value: UInt32 = 0
            for _ in 0..<4 {
                let c = bytes[index]
                let digit: UInt32
                switch c {
                case 0x30...0x39: digit = UInt32(c - 0x30)
                case 0x61...0x66: digit = UInt32(c - 0x61 + 10)
                case 0x41...0x46: digit = UInt32(c - 0x41 + 10)
                default: throw error("bad hex digit")
                }
                value = value * 16 + digit
                index += 1
            }
            return value
        }

        /// Returns the decoded string (escapes resolved). index starts on the opening quote and ends after the closing one.
        mutating func string(isKey: Bool) throws -> String {
            index += 1
            var out = [UInt8]()
            while true {
                guard index < bytes.count else { throw error("unterminated string") }
                let c = bytes[index]
                if c == 0x22 { index += 1; break }
                if c < 0x20 { throw error("control byte in string") }
                if c != 0x5C { out.append(c); index += 1; continue }
                index += 1
                guard index < bytes.count else { throw error("unterminated escape") }
                let e = bytes[index]; index += 1
                switch e {
                case 0x22, 0x5C, 0x2F: out.append(e)
                case 0x62: out.append(0x08)
                case 0x66: out.append(0x0C)
                case 0x6E: out.append(0x0A)
                case 0x72: out.append(0x0D)
                case 0x74: out.append(0x09)
                case 0x75:
                    var unit = try hex4()
                    if unit >= 0xDC00 && unit <= 0xDFFF { throw error("lone low surrogate") }
                    if unit >= 0xD800 && unit <= 0xDBFF {
                        guard index + 1 < bytes.count, bytes[index] == 0x5C, bytes[index + 1] == 0x75 else { throw error("lone high surrogate") }
                        index += 2
                        let low = try hex4()
                        guard low >= 0xDC00 && low <= 0xDFFF else { throw error("lone high surrogate") }
                        unit = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
                    }
                    guard let scalar = Unicode.Scalar(unit) else { throw error("invalid scalar") }
                    if isKey && unit == 0 { throw error("NUL in key") }
                    out.append(contentsOf: Array(String(Character(scalar)).utf8))
                default: throw error("bad escape")
                }
            }
            let text = String(decoding: out, as: UTF8.self)
            guard Array(text.utf8) == out else { throw error("invalid UTF-8") }
            return text
        }

        mutating func number() throws {
            let start = index
            if bytes[index] == 0x2D { index += 1 }
            guard index < bytes.count else { throw error("bad number") }
            if bytes[index] == 0x30 { index += 1 }
            else if bytes[index] >= 0x31 && bytes[index] <= 0x39 { while index < bytes.count, bytes[index] >= 0x30 && bytes[index] <= 0x39 { index += 1 } }
            else { throw error("bad number") }
            var plain = true
            if index < bytes.count, bytes[index] == 0x2E {
                plain = false; index += 1
                let digits = index
                while index < bytes.count, bytes[index] >= 0x30 && bytes[index] <= 0x39 { index += 1 }
                guard index > digits else { throw error("bad fraction") }
            }
            if index < bytes.count, bytes[index] == 0x65 || bytes[index] == 0x45 {
                plain = false; index += 1
                if index < bytes.count, bytes[index] == 0x2B || bytes[index] == 0x2D { index += 1 }
                let digits = index
                while index < bytes.count, bytes[index] >= 0x30 && bytes[index] <= 0x39 { index += 1 }
                guard index > digits else { throw error("bad exponent") }
            }
            if plain && Array(bytes[start..<index]) == [0x2D, 0x30] { throw error("negative zero") }
        }
    }
}

/// Parsed, hash-verified identity of the approved proposal.
private struct StudioProposalIdentity {
    let ownerId: String, collection: String, requestId: String, factId: String, operation: String
    let expectedVersion: Int
    let content: String?
}

private enum StudioJSON {
    /// Strict scan first (grammar, duplicate keys at any depth, surrogates, NUL), then the Foundation parse of the same bytes.
    static func object(_ text: String) -> [String: Any]? {
        let bytes = Array(text.utf8)
        guard (try? StudioStrictJSON.validate(bytes)) != nil,
              let value = try? JSONSerialization.jsonObject(with: Data(bytes), options: []) else { return nil }
        return value as? [String: Any]
    }
    static func string(_ v: Any?) -> String? {
        guard let s = v as? String, !s.isEmpty, s.utf8.count <= 256 else { return nil }
        return s
    }
    static let maxSafeInteger = 9_007_199_254_740_991

    /// JSON integer only: rejects booleans (bridged as NSNumber), floats, strings, null, and values outside +-(2^53-1)
    /// (also anything that does not fit Int64 exactly). No abs(): Int64.min must not trap.
    static func integer(_ v: Any?) -> Int? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), !CFNumberIsFloatType(n) else { return nil }
        let i = n.int64Value
        guard NSNumber(value: i) == n, i >= -Int64(maxSafeInteger), i <= Int64(maxSafeInteger) else { return nil }
        return Int(i)
    }
    /// JSON.stringify-compatible string literal (quote, backslash and C0 controls escaped; everything else literal).
    static func literal(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        return out + "\""
    }
}

final class StudioPresenceSigner {
    private struct Pending {
        let proposalDigest: String
        let identity: StudioProposalIdentity
        let expiresAtMs: Int
        let session: StudioPresenceSession
        let key: StudioPresenceResolvedKey
        let publicKey: P256.Signing.PublicKey
    }

    private let evaluator: StudioPresenceEvaluator
    private let key: StudioPresenceSigningKey
    private let clock: () -> Date
    private let ttl: TimeInterval
    private var pending: [String: Pending] = [:]
    private var consumed = Set<String>()
    private var signed = false

    init(evaluator: StudioPresenceEvaluator, key: StudioPresenceSigningKey, ttl: TimeInterval = StudioPresenceLimits.defaultTTL, clock: @escaping () -> Date = Date.init) {
        self.evaluator = evaluator
        self.key = key
        self.ttl = ttl
        self.clock = clock
    }

    /// True once one signature was produced; a process signs at most once.
    var hasSigned: Bool { signed }

    // MARK: authorize

    func authorize(proposalPayload payload: String, proposalDigest digest: String) throws -> StudioPresenceAuthorization {
        guard !signed else { throw StudioPresenceError(.authReused) }
        let data = Data(payload.utf8)
        guard data.count <= StudioPresenceLimits.maxProposalBytes else { throw StudioPresenceError(.inputTooLarge) }
        guard StudioPresenceText.isHex64(digest) else { throw StudioPresenceError(.invalidRequest) }
        // Nothing below may use any text that was not covered by this hash.
        guard StudioPresenceText.sha256Hex(data) == digest else { throw StudioPresenceError(.digestMismatch) }
        let identity = try Self.parseProposal(payload)
        let prefix = String(digest.prefix(12))
        let reason = Self.reasonText(identity, digestPrefix: prefix)
        // A new request replaces (and invalidates) any earlier pending authorization.
        for old in pending.values { old.session.invalidate() }
        pending.removeAll()
        // Phase 2: resolve the key ONCE, non-interactively, and fingerprint exactly that key. No prompt yet.
        // Unresolvable key or invalid public point -> SIGNING_FAILED (the key, not the user's presence, is the problem;
        // PRESENCE_UNAVAILABLE would wrongly suggest retrying the biometric). Nothing is shown to the user.
        let session = evaluator.makeSession()
        let resolved: StudioPresenceResolvedKey, publicKey: P256.Signing.PublicKey, fingerprint: String
        do {
            resolved = try key.resolve(session: session)
            let x963 = resolved.publicKeyX963
            guard let fp = StudioKeyFingerprint.of(x963: x963), let pk = try? P256.Signing.PublicKey(x963Representation: x963) else {
                throw StudioPresenceError(.signingFailed)
            }
            fingerprint = fp; publicKey = pk
        } catch {
            session.invalidate()
            throw StudioPresenceError(.signingFailed)
        }
        // Phase 3: presence, on the same session the key was resolved with.
        do { try evaluator.confirm(session, reason: reason) } catch { session.invalidate(); throw error }
        // Phase 4: the expiry clock starts only now that presence is confirmed; whole ms, floored.
        let expiresMs = StudioPresenceExpiry.ms(clock().addingTimeInterval(ttl))
        let id = Self.randomID()
        pending[id] = Pending(proposalDigest: digest, identity: identity, expiresAtMs: expiresMs, session: session, key: resolved, publicKey: publicKey)
        return StudioPresenceAuthorization(id: id, digestPrefix: prefix, expiresAt: StudioPresenceExpiry.date(ms: expiresMs), expiresAtMs: expiresMs,
                                           keyFingerprint: fingerprint, reason: reason)
    }

    private static func parseProposal(_ payload: String) throws -> StudioProposalIdentity {
        guard let obj = StudioJSON.object(payload),
              let owner = StudioJSON.string(obj["owner_id"]), let collection = StudioJSON.string(obj["collection"]),
              let request = StudioJSON.string(obj["request_id"]), let fact = StudioJSON.string(obj["fact_id"]),
              let operation = obj["operation"] as? String, operation == "put" || operation == "delete",
              let expected = StudioJSON.integer(obj["expected_version"]), expected >= 0, expected < StudioJSON.maxSafeInteger
        else { throw StudioPresenceError(.invalidRequest) }
        var content: String?
        if operation == "put" {
            guard let c = obj["content"] as? String else { throw StudioPresenceError(.invalidRequest) }
            content = c
        }
        return StudioProposalIdentity(ownerId: owner, collection: collection, requestId: request, factId: fact,
                                      operation: operation, expectedVersion: expected, content: content)
    }

    private static func reasonText(_ p: StudioProposalIdentity, digestPrefix: String) -> String {
        let idLimit = StudioPresenceLimits.reasonIdLimit
        var lines = [
            "Approve memory \(p.operation)",
            "Collection: " + StudioPresenceText.sanitize(p.collection, limit: idLimit),
            "Fact: " + StudioPresenceText.sanitize(p.factId, limit: idLimit)
        ]
        if let content = p.content {
            let excerpt = StudioPresenceText.sanitize(content, limit: StudioPresenceLimits.reasonContentLimit)
            lines.append("Content: " + (excerpt.isEmpty ? "(empty)" : excerpt))
        }
        lines.append("Digest: \(digestPrefix)")
        return lines.joined(separator: "\n")
    }

    private static func randomID() -> String {
        var g = SystemRandomNumberGenerator()
        return (0..<2).map { _ in String(g.next() as UInt64, radix: 16) }.map { String(repeating: "0", count: 16 - $0.count) + $0 }.joined()
    }

    // MARK: sign

    private static let receiptKeys: Set<String> = ["owner_id", "collection_id", "request_id", "digest", "proposal_id", "approval_id",
                                                   "fact_id", "operation", "version", "actor", "committed_at_ms", "prev_hash"]
    private static let envelopeKeys: [String] = ["v", "kind", "chain_hash", "prev_hash", "seq", "key_id", "alg", "signed_at_ms", "owner_id",
                                                 "collection_id", "request_id", "proposal_id", "approval_id", "fact_id", "operation",
                                                 "version", "committed_at_ms"]

    /// The authorization is consumed by ANY sign attempt (success or failure) and its session is invalidated.
    func sign(authorizationID: String, receiptInput: String, envelope: String) throws -> StudioPresenceSignature {
        guard !signed else { throw StudioPresenceError(.authReused) }
        guard let auth = pending.removeValue(forKey: authorizationID) else {
            throw StudioPresenceError(consumed.contains(authorizationID) ? .authReused : .invalidRequest)
        }
        consumed.insert(authorizationID)
        defer { auth.session.invalidate() }
        guard !StudioPresenceExpiry.isExpired(nowMs: StudioPresenceExpiry.ms(clock()), expiresAtMs: auth.expiresAtMs) else { throw StudioPresenceError(.authExpired) }

        let rData = Data(receiptInput.utf8), eData = Data(envelope.utf8)
        guard rData.count <= StudioPresenceLimits.maxReceiptBytes, eData.count <= StudioPresenceLimits.maxEnvelopeBytes else {
            throw StudioPresenceError(.inputTooLarge)
        }

        // P -> D -> R: the receipt must carry the authorized digest AND the identity the user was shown.
        guard let r = StudioJSON.object(receiptInput), Set(r.keys) == Self.receiptKeys,
              let rOwner = StudioJSON.string(r["owner_id"]), let rCollection = StudioJSON.string(r["collection_id"]),
              let rRequest = StudioJSON.string(r["request_id"]), let rDigest = r["digest"] as? String,
              let rProposal = StudioJSON.string(r["proposal_id"]), let rApproval = StudioJSON.string(r["approval_id"]),
              let rFact = StudioJSON.string(r["fact_id"]), let rOperation = r["operation"] as? String,
              let rVersion = StudioJSON.integer(r["version"]), rVersion >= 1,
              let rCommitted = StudioJSON.integer(r["committed_at_ms"]), rCommitted >= 0,
              let rPrev = r["prev_hash"] as? String, StudioPresenceText.isHex64(rPrev),
              r["actor"] is String || r["actor"] is NSNull
        else { throw StudioPresenceError(.invalidRequest) }
        guard rDigest == auth.proposalDigest else { throw StudioPresenceError(.digestMismatch) }
        let id = auth.identity
        guard rOwner == id.ownerId, rCollection == id.collection, rRequest == id.requestId, rFact == id.factId, rOperation == id.operation else {
            throw StudioPresenceError(.receiptMismatch)
        }
        // The ledger always commits version = expected_version + 1 (put and delete). Exact, overflow-checked; +0, +2 or any other delta is refused.
        let (nextVersion, overflow) = id.expectedVersion.addingReportingOverflow(1)
        guard !overflow, rVersion == nextVersion else { throw StudioPresenceError(.receiptMismatch) }

        // R -> chain_hash.
        let chainHash = StudioPresenceText.sha256Hex(rData)
        guard let e = StudioJSON.object(envelope), Set(e.keys) == Set(Self.envelopeKeys) else { throw StudioPresenceError(.invalidRequest) }
        guard let eChain = e["chain_hash"] as? String, eChain == chainHash else { throw StudioPresenceError(.chainHashMismatch) }

        // chain_hash -> E: constants, field equality with R, strict types.
        guard StudioJSON.integer(e["v"]) == 2, e["kind"] as? String == "receipt", e["alg"] as? String == "ES256",
              let seq = StudioJSON.integer(e["seq"]), seq >= 1,
              let keyId = StudioJSON.string(e["key_id"]),
              let signedAt = StudioJSON.integer(e["signed_at_ms"]), signedAt >= 0,
              e["prev_hash"] as? String == rPrev,
              e["owner_id"] as? String == rOwner, e["collection_id"] as? String == rCollection, e["request_id"] as? String == rRequest,
              e["proposal_id"] as? String == rProposal, e["approval_id"] as? String == rApproval, e["fact_id"] as? String == rFact,
              e["operation"] as? String == rOperation, StudioJSON.integer(e["version"]) == rVersion,
              StudioJSON.integer(e["committed_at_ms"]) == rCommitted
        else { throw StudioPresenceError(.envelopeMismatch) }

        // The signed bytes must be exactly the canonical text the verifier recomputes (canonicalSignaturePayload).
        let lit = StudioJSON.literal
        let canonical = "{\"v\":2,\"kind\":\"receipt\",\"chain_hash\":\(lit(chainHash)),\"prev_hash\":\(lit(rPrev)),\"seq\":\(seq),"
            + "\"key_id\":\(lit(keyId)),\"alg\":\"ES256\",\"signed_at_ms\":\(signedAt),\"owner_id\":\(lit(rOwner)),"
            + "\"collection_id\":\(lit(rCollection)),\"request_id\":\(lit(rRequest)),\"proposal_id\":\(lit(rProposal)),"
            + "\"approval_id\":\(lit(rApproval)),\"fact_id\":\(lit(rFact)),\"operation\":\(lit(rOperation)),"
            + "\"version\":\(rVersion),\"committed_at_ms\":\(rCommitted)}"
        guard canonical == envelope else { throw StudioPresenceError(.envelopeMismatch) }

        let digestHex = StudioPresenceText.sha256Hex(eData)
        let der: Data
        do { der = try auth.key.signDER(message: Data(digestHex.utf8), session: auth.session) }
        catch let error as StudioPresenceError { throw error }
        catch StudioKeychainSignerError.userCancelled { throw StudioPresenceError(.userCancelled) }
        catch { throw StudioPresenceError(.signingFailed) }
        let raw: Data
        do { raw = try StudioKeychainSigner.rawSignature(fromDER: der) } catch { throw StudioPresenceError(.signingFailed) }
        // The signature must verify under the very key that was fingerprinted in authorize (defense in depth).
        guard let sig = try? P256.Signing.ECDSASignature(rawRepresentation: raw), auth.publicKey.isValidSignature(sig, for: Data(digestHex.utf8)) else {
            throw StudioPresenceError(.signingFailed)
        }
        signed = true
        return StudioPresenceSignature(signature: StudioKeychainSigner.base64url(raw), signatureDigest: digestHex)
    }
}

// MARK: - Production adapters (LocalAuthentication + Secure Enclave). Not exercised by the mock tests.

final class StudioLAPresenceSession: StudioPresenceSession {
    let context: LAContext
    init(context: LAContext) { self.context = context }
    func invalidate() { context.invalidate() }
}

/// Reply box for the evaluatePolicy completion handler. @unchecked Sendable is justified: every access is guarded by `lock`,
/// and the semaphore orders the single write before the single read.
private final class StudioLAResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: (Bool, Error?) = (false, nil)
    func set(_ ok: Bool, _ error: Error?) { lock.lock(); stored = (ok, error); lock.unlock() }
    func get() -> (Bool, Error?) { lock.lock(); defer { lock.unlock() }; return stored }
}

struct StudioLAPresenceEvaluator: StudioPresenceEvaluator {
    /// A fresh LAContext that has NOT been evaluated yet; the key is resolved with it before the prompt.
    func makeSession() -> StudioPresenceSession {
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        return StudioLAPresenceSession(context: context)
    }

    /// evaluatePolicy on the SAME context that already resolved the key.
    func confirm(_ session: StudioPresenceSession, reason: String) throws {
        guard let la = session as? StudioLAPresenceSession else { throw StudioPresenceError(.presenceUnavailable) }
        let context = la.context
        context.interactionNotAllowed = false   // resolve() turned interaction off; the prompt itself must be allowed
        let box = StudioLAResultBox()
        let done = DispatchSemaphore(value: 0)
        context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, error in
            box.set(ok, error)
            done.signal()
        }
        done.wait()
        let (ok, error) = box.get()
        guard ok else { throw Self.map(error) }
        context.interactionNotAllowed = true    // from now on any further interaction fails closed
    }

    static func map(_ error: Error?) -> StudioPresenceError {
        guard let la = error as? LAError else { return StudioPresenceError(.presenceUnavailable) }
        switch la.code {
        case .userCancel, .appCancel, .systemCancel, .userFallback: return StudioPresenceError(.userCancelled)
        default: return StudioPresenceError(.presenceUnavailable)   // not available/enrolled, lockout, passcode not set, auth failed
        }
    }
}

/// Secure Enclave key, resolved ONCE per authorization with the (not yet evaluated) LAContext of the session.
/// [NOT VERIFIED ON HARDWARE] that the context evaluated AFTER this lookup (evaluatePolicy in confirm) is honored by the
/// SecKey reference found here at signing time. If the system did not honor it, interactionNotAllowed makes the signature
/// fail closed (SIGNING_FAILED) instead of opening a second prompt without the reason text.
struct StudioSecureEnclaveResolvedKey: StudioPresenceResolvedKey {
    let privateKey: SecKey
    let publicKeyX963: Data
    func signDER(message: Data, session: StudioPresenceSession) throws -> Data {
        guard let la = session as? StudioLAPresenceSession else { throw StudioPresenceError(.signingFailed) }
        la.context.interactionNotAllowed = true
        return try StudioKeychainSigner.signMessageDER(message, key: privateKey)
    }
}

struct StudioSecureEnclaveSigningKey: StudioPresenceSigningKey {
    let name: String
    func resolve(session: StudioPresenceSession) throws -> StudioPresenceResolvedKey {
        guard let la = session as? StudioLAPresenceSession else { throw StudioPresenceError(.signingFailed) }
        la.context.interactionNotAllowed = true   // lookup must never prompt
        let key = try StudioKeychainSigner.loadKey(name: name, context: la.context)
        guard let publicKey = SecKeyCopyPublicKey(key), let x963 = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
            throw StudioKeychainSignerError.publicKey
        }
        return StudioSecureEnclaveResolvedKey(privateKey: key, publicKeyX963: x963)
    }
}

// MARK: - Layer 3: JSON-lines protocol

enum StudioPresenceProtocol {
    static let format = "shared-memory-presence-signer-v1"
    static let maxLineBytes = 256 * 1024

    /// Reads one JSON request per line from `input` and writes one JSON response per line to `output`.
    /// Returns after EOF or after the first successful signature (at most one signature per process).
    static func run(input: () -> String?, output: (String) -> Void, signer: StudioPresenceSigner) {
        while let line = input() {
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            output(respond(to: line, signer: signer))
            if signer.hasSigned { return }
        }
    }

    static func respond(to line: String, signer: StudioPresenceSigner) -> String {
        guard line.utf8.count <= maxLineBytes else { return failure(.inputTooLarge) }
        guard let request = StudioJSON.object(line), request["format"] as? String == format, let op = request["op"] as? String else {
            return failure(.invalidRequest)
        }
        do {
            switch op {
            case "authorize":
                // Unknown keys are refused: the caller can never smuggle e.g. a key or fingerprint into the request.
                guard Set(request.keys) == ["format", "op", "proposal_payload", "proposal_digest"] else { return failure(.invalidRequest) }
                guard let payload = request["proposal_payload"] as? String, let digest = request["proposal_digest"] as? String else {
                    return failure(.invalidRequest)
                }
                let auth = try signer.authorize(proposalPayload: payload, proposalDigest: digest)
                return encode(["ok": true, "format": format, "authorization_id": auth.id, "digest_prefix": auth.digestPrefix,
                               "expires_at_ms": auth.expiresAtMs, "key_fingerprint": auth.keyFingerprint])
            case "sign":
                guard let id = request["authorization_id"] as? String, let receipt = request["receipt_input"] as? String,
                      let envelope = request["envelope"] as? String else { return failure(.invalidRequest) }
                let result = try signer.sign(authorizationID: id, receiptInput: receipt, envelope: envelope)
                return encode(["ok": true, "format": format, "signature": result.signature, "signature_digest": result.signatureDigest])
            default:
                return failure(.invalidRequest)
            }
        } catch let error as StudioPresenceError {
            return failure(error.code)
        } catch {
            return failure(.signingFailed)
        }
    }

    private static func failure(_ code: StudioPresenceCode) -> String {
        encode(["ok": false, "format": format, "code": code.rawValue])
    }

    private static func encode(_ object: [String: Any]) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{\"ok\":false}".utf8)
        return String(decoding: data, as: UTF8.self)
    }
}

extension StudioPresenceSigner {
    /// Entry point for a future helper main: runPresenceProtocol(input:output:signer:).
    static func runPresenceProtocol(input: () -> String?, output: (String) -> Void, signer: StudioPresenceSigner) {
        StudioPresenceProtocol.run(input: input, output: output, signer: signer)
    }
}
