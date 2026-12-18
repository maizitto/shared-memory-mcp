import CryptoKit
import Foundation

// Test driver for StudioKeychainSigner.swift. Compile with it (never into the app):
//   swiftc -swift-version 5 -target arm64-apple-macos13.0 scripts/macos/tests/main.swift scripts/macos/app/StudioKeychainSigner.swift -o "$TMPDIR/opus-lot-b/signer-tests"
// Modes: no arguments -> run the unit tests; `--serve <private-scalar-base64url>` -> JSON-lines protocol on stdin/stdout
// with an auto-approving mock presence and a software key (used by presence-signer-cross.test.mjs).
// Only fictional data and in-memory CryptoKit keys are used: no Keychain, no Secure Enclave, no LocalAuthentication.

// MARK: mocks

final class MockSession: StudioPresenceSession {
    var invalidated = false
    func invalidate() { invalidated = true }
}

final class MockEvaluator: StudioPresenceEvaluator {
    var result: Result<Void, StudioPresenceError> = .success(())
    /// Runs while the (mock) user is "looking at" the prompt; used to advance the injected clock.
    var onConfirm: (() -> Void)?
    private(set) var reasons: [String] = []
    private(set) var sessions: [MockSession] = []
    func makeSession() -> StudioPresenceSession { let s = MockSession(); sessions.append(s); return s }
    func confirm(_ session: StudioPresenceSession, reason: String) throws {
        reasons.append(reason)
        onConfirm?()
        try result.get()
    }
}

final class SoftwareResolvedKey: StudioPresenceResolvedKey {
    let key: P256.Signing.PrivateKey
    let publicKeyX963: Data
    weak var owner: SoftwareKey?
    init(key: P256.Signing.PrivateKey, publicKeyX963: Data, owner: SoftwareKey) { self.key = key; self.publicKeyX963 = publicKeyX963; self.owner = owner }
    func signDER(message: Data, session: StudioPresenceSession) throws -> Data {
        if let failure = owner?.failure { throw failure }
        owner?.messages.append(message)
        // `signWith` lets a test sign with a different key than the one that was fingerprinted.
        return try (owner?.signWith ?? key).signature(for: message).derRepresentation
    }
}

final class SoftwareKey: StudioPresenceSigningKey {
    let key: P256.Signing.PrivateKey
    var failure: Error?
    var resolveFailure: Error?
    var signWith: P256.Signing.PrivateKey?
    /// Overrides the public point reported by the resolved key (to test invalid points).
    var publicOverride: Data?
    private(set) var resolveCount = 0
    var messages: [Data] = []
    init(_ key: P256.Signing.PrivateKey = P256.Signing.PrivateKey()) { self.key = key }
    func resolve(session: StudioPresenceSession) throws -> StudioPresenceResolvedKey {
        resolveCount += 1
        if let resolveFailure { throw resolveFailure }
        return SoftwareResolvedKey(key: key, publicKeyX963: publicOverride ?? key.publicKey.x963Representation, owner: self)
    }
}

// MARK: harness

// Single-threaded test counters; nonisolated(unsafe) is safe here because nothing runs concurrently.
nonisolated(unsafe) var failures = 0
nonisolated(unsafe) var checks = 0
func check(_ ok: Bool, _ name: String, line: Int = #line) {
    checks += 1
    if !ok { failures += 1; print("FAIL line \(line): \(name)") }
}
func code(_ body: () throws -> Void) -> String? {
    do { try body(); return nil } catch let e as StudioPresenceError { return e.code.rawValue } catch { return "OTHER:\(error)" }
}
func b64urlDecode(_ s: String) -> Data? {
    var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while t.count % 4 != 0 { t += "=" }
    return Data(base64Encoded: t)
}
func hex(_ s: String) -> Data {
    var d = Data(); var i = s.startIndex
    while i < s.endIndex { let j = s.index(i, offsetBy: 2); d.append(UInt8(s[i..<j], radix: 16)!); i = j }
    return d
}
func sha(_ s: String) -> String { StudioPresenceText.sha256Hex(Data(s.utf8)) }

// MARK: fixtures (fictional)

let owner = "owner-demo", collection = "notes-demo", factId = "fact-demo-1", requestId = "req-demo-1"
let proposalId = "prop-demo-1", approvalId = "appr-demo-1", keyId = "k-demo000000000000000000"
let prevHash = String(repeating: "0", count: 64)
let proposalPayload = "{\"owner_id\":\"\(owner)\",\"collection\":\"\(collection)\",\"request_id\":\"\(requestId)\",\"fact_id\":\"\(factId)\",\"operation\":\"put\",\"expected_version\":0,\"content\":\"The demo bakery opens at 7.\",\"source\":\"demo\",\"observed_at\":\"2026-01-01T00:00:00.000Z\",\"valid_from\":\"2026-01-01T00:00:00.000Z\",\"expires_at\":null}"
let proposalDigest = sha(proposalPayload)

func receiptText(digest: String = proposalDigest, fact: String = factId, op: String = "put", version: String = "1", collectionId: String = collection, extra: String = "") -> String {
    "{\"owner_id\":\"\(owner)\",\"collection_id\":\"\(collectionId)\",\"request_id\":\"\(requestId)\",\"digest\":\"\(digest)\",\"proposal_id\":\"\(proposalId)\",\"approval_id\":\"\(approvalId)\",\"fact_id\":\"\(fact)\",\"operation\":\"\(op)\",\"version\":\(version),\"actor\":\"demo-actor\",\"committed_at_ms\":1767225600000,\"prev_hash\":\"\(prevHash)\"\(extra)}"
}
func envelopeText(chain: String, collectionId: String = collection, version: Int = 1, kind: String = "receipt", v: Int = 2, alg: String = "ES256", ops: String = "put", prev: String = prevHash, seq: String = "1") -> String {
    "{\"v\":\(v),\"kind\":\"\(kind)\",\"chain_hash\":\"\(chain)\",\"prev_hash\":\"\(prev)\",\"seq\":\(seq),\"key_id\":\"\(keyId)\",\"alg\":\"\(alg)\",\"signed_at_ms\":1767225601000,\"owner_id\":\"\(owner)\",\"collection_id\":\"\(collectionId)\",\"request_id\":\"\(requestId)\",\"proposal_id\":\"\(proposalId)\",\"approval_id\":\"\(approvalId)\",\"fact_id\":\"\(factId)\",\"operation\":\"\(ops)\",\"version\":\(version),\"committed_at_ms\":1767225600000}"
}
let goodReceipt = receiptText()
let goodEnvelope = envelopeText(chain: sha(goodReceipt))

struct Rig {
    let evaluator = MockEvaluator()
    let key: SoftwareKey
    let signer: StudioPresenceSigner
    let clock: Clock
    final class Clock { var now = Date(timeIntervalSince1970: 1_000_000) }
    init(key: SoftwareKey = SoftwareKey()) {
        let c = Clock(); clock = c
        let k = key; self.key = k
        signer = StudioPresenceSigner(evaluator: evaluator, key: k, clock: { c.now })
    }
}

// MARK: DER -> P1363

func derInt(_ bytes: [UInt8]) -> [UInt8] { [0x02, UInt8(bytes.count)] + bytes }
func derSeq(_ parts: [UInt8]...) -> Data { let body = parts.flatMap { $0 }; return Data([0x30, UInt8(body.count)] + body) }
func testDER() {
    let r32 = [UInt8](repeating: 0x11, count: 32), s32 = [UInt8](repeating: 0x22, count: 32)
    check((try? StudioKeychainSigner.rawSignature(fromDER: derSeq(derInt(r32), derInt(s32)))) == Data(r32 + s32), "plain 32/32")
    // high bit set needs a 33-byte integer with a leading 0
    let hi = [UInt8](repeating: 0xFF, count: 32)
    check((try? StudioKeychainSigner.rawSignature(fromDER: derSeq(derInt([0] + hi), derInt(s32)))) == Data(hi + s32), "length 33 with leading zero")
    // short r gets left padded
    let short = [UInt8](repeating: 0x05, count: 30)
    check((try? StudioKeychainSigner.rawSignature(fromDER: derSeq(derInt(short), derInt(s32)))) == Data([0, 0] + short + s32), "short r padded")
    check((try? StudioKeychainSigner.rawSignature(fromDER: derSeq(derInt([1]), derInt([2])))) == Data([UInt8](repeating: 0, count: 31) + [1] + [UInt8](repeating: 0, count: 31) + [2]), "tiny r/s")
    // leading-zero value of 31 bytes after the 0x00 pad of a non-high-bit first byte is a minimal 31-byte integer
    let z = [UInt8(0x01)] + [UInt8](repeating: 0xAB, count: 30)
    check((try? StudioKeychainSigner.rawSignature(fromDER: derSeq(derInt(z), derInt(s32)))) == Data([0] + z + s32), "leading zero scalar byte")
    let bad: [(String, Data)] = [
        ("empty", Data()),
        ("not sequence", Data([0x31, 0x00])),
        ("truncated", Data([0x30, 0x06, 0x02, 0x01, 0x01])),
        ("trailing", derSeq(derInt([1]), derInt([2])) + Data([0])),
        ("long form length", Data([0x30, 0x81, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02])),
        ("negative int", derSeq(derInt([0x80]), derInt([2]))),
        ("non-minimal pad", derSeq(derInt([0, 1]), derInt([2]))),
        ("zero r", derSeq(derInt([0]), derInt([2]))),
        ("zero s", derSeq(derInt([1]), derInt([0]))),
        ("empty int", derSeq([0x02, 0x00], derInt([2]))),
        ("34 byte int", derSeq(derInt([0, 0x80] + [UInt8](repeating: 1, count: 32)), derInt([2]))),
        ("33 bytes no pad", derSeq(derInt([UInt8](repeating: 1, count: 33)), derInt([2]))),
        ("wrong tag", derSeq([0x04, 0x01, 0x01], derInt([2]))),
        ("outer length wrong", Data([0x30, 0x07, 0x02, 0x01, 0x01, 0x02, 0x01, 0x02])),
        ("only r", derSeq(derInt([1]))),
    ]
    for (name, der) in bad {
        let r: Result<Data, Error> = Result { try StudioKeychainSigner.rawSignature(fromDER: der) }
        if case .failure(let e) = r, case StudioKeychainSignerError.invalidDER = e { checks += 1 } else { checks += 1; failures += 1; print("FAIL DER malformed accepted: \(name)") }
    }
    // random real signatures round trip
    for _ in 0..<200 {
        let k = P256.Signing.PrivateKey(); let msg = Data((0..<20).map { _ in UInt8.random(in: 0...255) })
        let sig = try! k.signature(for: msg)
        let raw = try? StudioKeychainSigner.rawSignature(fromDER: sig.derRepresentation)
        if raw != sig.rawRepresentation { check(false, "DER round trip vs CryptoKit raw"); break }
    }
    check(true, "round trip done")
}

// MARK: sanitization

func testSanitize() {
    let S = StudioPresenceText.sanitize
    check(S("a\u{0}b\u{7}c", 50) == "abc", "controls dropped")
    check(S("a\u{202E}b\u{2066}c\u{2069}d\u{200E}e\u{200F}f\u{200B}g\u{FEFF}h", 50) == "abcdefgh", "bidi/zero-width dropped")
    check(S("  a \t\n  b\u{00A0}\u{00A0}c  ", 50) == "a b c", "whitespace collapsed and trimmed")
    check(S("a\u{2028}b\u{2029}c", 50) == "abc", "line/paragraph separators dropped")
    check(S("\u{E000}x", 50) == "x", "private use dropped")
    check(S(String(repeating: "x", count: 500), 10) == String(repeating: "x", count: 9) + "…", "truncation with ellipsis")
    check(S("exact", 5) == "exact", "exact limit kept")
    check(S(String(repeating: "👨‍👩‍👧", count: 20), 5).count == 5, "truncation by Character")
    check(S(String(repeating: "e\u{301}", count: 1000), 10).count <= 10, "combining flood bounded")
    check(S("\u{202E}\u{200B}", 10) == "", "only invisible -> empty")
}

// MARK: signer flow

func testHappyPath() {
    let rig = Rig()
    let auth = try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    check(auth.digestPrefix == String(proposalDigest.prefix(12)), "digest prefix")
    check(rig.evaluator.reasons.count == 1 && rig.evaluator.reasons[0].contains("Content: The demo bakery opens at 7."), "reason has content")
    check(rig.evaluator.reasons[0].contains("Collection: \(collection)") && rig.evaluator.reasons[0].contains("Fact: \(factId)") && rig.evaluator.reasons[0].contains("Digest: \(auth.digestPrefix)"), "reason has collection/fact/digest")
    check(rig.evaluator.reasons[0].hasPrefix("Approve memory put"), "reason has operation")
    let result = try! rig.signer.sign(authorizationID: auth.id, receiptInput: goodReceipt, envelope: goodEnvelope)
    check(result.signatureDigest == sha(goodEnvelope), "signature digest = sha256hex(E)")
    check(result.signature.count == 86 && result.signature.range(of: "^[A-Za-z0-9_-]{86}$", options: .regularExpression) != nil, "86 char base64url")
    let raw = b64urlDecode(result.signature)!
    check(raw.count == 64, "64 raw bytes")
    let sig = try! P256.Signing.ECDSASignature(rawRepresentation: raw)
    check(rig.key.key.publicKey.isValidSignature(sig, for: Data(result.signatureDigest.utf8)), "CryptoKit verifies on UTF-8 hex digest")
    check(rig.key.messages.count == 1 && rig.key.messages[0] == Data(sha(goodEnvelope).utf8), "key got digestHex text")
    check(rig.evaluator.sessions[0].invalidated, "session invalidated after sign")
    check(code { _ = try rig.signer.sign(authorizationID: auth.id, receiptInput: goodReceipt, envelope: goodEnvelope) } == "AUTH_REUSED", "reuse refused")
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "AUTH_REUSED", "one signature per process")
}

func fresh() -> (Rig, StudioPresenceAuthorization) {
    let rig = Rig()
    return (rig, try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest))
}
func signCode(_ r: Rig, _ a: StudioPresenceAuthorization, _ receipt: String, _ env: String) -> String? {
    code { _ = try r.signer.sign(authorizationID: a.id, receiptInput: receipt, envelope: env) }
}

func dummyAuth(_ id: String) -> StudioPresenceAuthorization {
    StudioPresenceAuthorization(id: id, digestPrefix: "", expiresAt: Date(), expiresAtMs: 0, keyFingerprint: "", reason: "")
}

func testAuthorizeMismatches() {
    let rig = Rig()
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload + " ", proposalDigest: proposalDigest) } == "DIGEST_MISMATCH", "P changed by a space")
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: String(repeating: "a", count: 64)) } == "DIGEST_MISMATCH", "wrong D")
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest.uppercased()) } == "INVALID_REQUEST", "uppercase D refused")
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: "abc") } == "INVALID_REQUEST", "short D")
    let junk = "not json"
    check(code { _ = try rig.signer.authorize(proposalPayload: junk, proposalDigest: sha(junk)) } == "INVALID_REQUEST", "unparseable P with valid hash")
    let noOp = "{\"owner_id\":\"o\",\"collection\":\"c\",\"request_id\":\"r\",\"fact_id\":\"f\",\"operation\":\"drop\",\"expected_version\":0}"
    check(code { _ = try rig.signer.authorize(proposalPayload: noOp, proposalDigest: sha(noOp)) } == "INVALID_REQUEST", "bad operation")
    let boolVer = "{\"owner_id\":\"o\",\"collection\":\"c\",\"request_id\":\"r\",\"fact_id\":\"f\",\"operation\":\"delete\",\"expected_version\":true}"
    check(code { _ = try rig.signer.authorize(proposalPayload: boolVer, proposalDigest: sha(boolVer)) } == "INVALID_REQUEST", "boolean expected_version")
    let floatVer = "{\"owner_id\":\"o\",\"collection\":\"c\",\"request_id\":\"r\",\"fact_id\":\"f\",\"operation\":\"delete\",\"expected_version\":1.5}"
    check(code { _ = try rig.signer.authorize(proposalPayload: floatVer, proposalDigest: sha(floatVer)) } == "INVALID_REQUEST", "float expected_version")
    check(rig.evaluator.reasons.isEmpty, "no prompt shown for any unverified/invalid input")
    let del = "{\"owner_id\":\"o\",\"collection\":\"c\",\"request_id\":\"r\",\"fact_id\":\"f\",\"operation\":\"delete\",\"expected_version\":3}"
    let a = try? rig.signer.authorize(proposalPayload: del, proposalDigest: sha(del))
    check(a != nil && rig.evaluator.reasons.last?.hasPrefix("Approve memory delete") == true && rig.evaluator.reasons.last?.contains("Content:") == false, "delete reason without content")
}

func testReasonSanitization() {
    let evil = "Safe\u{202E}evil\u{0}\n\n\(String(repeating: "A", count: 1000))"
    let obj: [String: Any] = ["owner_id": "o", "collection": "c\u{202E}x", "request_id": "r", "fact_id": "f", "operation": "put", "expected_version": 0, "content": evil]
    let p = String(decoding: try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), as: UTF8.self)
    let rig = Rig()
    let a = try! rig.signer.authorize(proposalPayload: p, proposalDigest: sha(p))
    let reason = rig.evaluator.reasons[0]
    check(!reason.unicodeScalars.contains { $0 == "\u{202E}" || $0 == "\u{0}" }, "reason has no bidi/control")
    check(reason.contains("Content: Safeevil A"), "reason content sanitized")
    check(reason.split(separator: "\n").count == 5, "reason is exactly 5 lines (no injected lines)")
    check(reason.count < 400, "reason bounded")
    check(a.reason == reason, "authorization carries the shown reason")
    let empty: [String: Any] = ["owner_id": "o", "collection": "c", "request_id": "r", "fact_id": "f", "operation": "put", "expected_version": 0, "content": "\u{200B}"]
    let p2 = String(decoding: try! JSONSerialization.data(withJSONObject: empty, options: [.sortedKeys]), as: UTF8.self)
    _ = try? rig.signer.authorize(proposalPayload: p2, proposalDigest: sha(p2))
    check(rig.evaluator.reasons.last?.contains("Content: (empty)") == true, "invisible-only content shown as (empty)")
}

func testSignMismatches() {
    var (rig, a) = fresh()
    check(signCode(rig, a, receiptText(digest: String(repeating: "b", count: 64)), envelopeText(chain: sha(receiptText(digest: String(repeating: "b", count: 64))))) == "DIGEST_MISMATCH", "R.digest != D")
    (rig, a) = fresh()
    check(signCode(rig, a, goodReceipt, envelopeText(chain: String(repeating: "c", count: 64))) == "CHAIN_HASH_MISMATCH", "E.chain_hash != sha(R)")
    // the R/P identity binding: same digest, different fact / operation / collection
    for (name, r) in [("fact", receiptText(fact: "fact-other")), ("operation", receiptText(op: "delete")), ("collection", receiptText(collectionId: "notes-other"))] {
        (rig, a) = fresh()
        check(signCode(rig, a, r, envelopeText(chain: sha(r))) == "RECEIPT_MISMATCH", "R vs P \(name)")
    }
    // E vs R fields
    let cases: [(String, String)] = [
        ("collection", envelopeText(chain: sha(goodReceipt), collectionId: "notes-other")),
        ("version", envelopeText(chain: sha(goodReceipt), version: 2)),
        ("operation", envelopeText(chain: sha(goodReceipt), ops: "delete")),
        ("prev_hash", envelopeText(chain: sha(goodReceipt), prev: String(repeating: "d", count: 64))),
        ("kind", envelopeText(chain: sha(goodReceipt), kind: "purge")),
        ("v", envelopeText(chain: sha(goodReceipt), v: 1)),
        ("alg", envelopeText(chain: sha(goodReceipt), alg: "ES384")),
        ("seq zero", envelopeText(chain: sha(goodReceipt), seq: "0")),
        ("seq bool", envelopeText(chain: sha(goodReceipt), seq: "true")),
        ("seq float", envelopeText(chain: sha(goodReceipt), seq: "1.0")),
    ]
    for (name, e) in cases {
        (rig, a) = fresh()
        check(signCode(rig, a, goodReceipt, e) == "ENVELOPE_MISMATCH", "E vs R: \(name)")
    }
    // non-canonical envelope text (whitespace) is refused: signed bytes must be what the verifier recomputes
    (rig, a) = fresh()
    check(signCode(rig, a, goodReceipt, goodEnvelope.replacingOccurrences(of: ",\"kind\"", with: ", \"kind\"")) == "ENVELOPE_MISMATCH", "non-canonical E refused")
    // unknown extra key in E / R
    (rig, a) = fresh()
    check(signCode(rig, a, goodReceipt, String(goodEnvelope.dropLast()) + ",\"x\":1}") == "INVALID_REQUEST", "extra E key")
    (rig, a) = fresh()
    let rx = receiptText(extra: ",\"x\":1")
    check(signCode(rig, a, rx, envelopeText(chain: sha(rx))) == "INVALID_REQUEST", "extra R key")
    // each failed attempt consumed its authorization and nothing was signed
    check(rig.key.messages.isEmpty && !rig.signer.hasSigned, "no signature on failures")
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "AUTH_REUSED", "failed attempt consumed authorization")
    check(rig.evaluator.sessions[0].invalidated, "session invalidated after failed attempt")
    check(signCode(rig, dummyAuth("nope"), goodReceipt, goodEnvelope) == "INVALID_REQUEST", "unknown authorization id")
}

func testLifecycle() {
    var (rig, a) = fresh()
    rig.clock.now = rig.clock.now.addingTimeInterval(120)
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "AUTH_EXPIRED", "expired at ttl")
    check(rig.evaluator.sessions[0].invalidated, "expired session invalidated")
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "AUTH_REUSED", "expired auth cannot be retried")
    (rig, a) = fresh()
    rig.clock.now = rig.clock.now.addingTimeInterval(119)
    check(signCode(rig, a, goodReceipt, goodEnvelope) == nil, "valid just before expiry")
    // user cancels / presence unavailable
    rig = Rig(); rig.evaluator.result = .failure(StudioPresenceError(.userCancelled))
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "USER_CANCELLED", "user cancelled")
    rig = Rig(); rig.evaluator.result = .failure(StudioPresenceError(.presenceUnavailable))
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "PRESENCE_UNAVAILABLE", "presence unavailable")
    check(signCode(rig, dummyAuth("x"), goodReceipt, goodEnvelope) == "INVALID_REQUEST", "no authorization after cancel")
    // a second authorize invalidates the first
    rig = Rig()
    let first = try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    _ = try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    check(rig.evaluator.sessions[0].invalidated, "older session invalidated by newer authorize")
    check(signCode(rig, first, goodReceipt, goodEnvelope) == "INVALID_REQUEST", "older authorization dead")
    // key-level cancel / failure mapping and a garbage signature from the key
    (rig, a) = fresh(); rig.key.failure = StudioKeychainSignerError.userCancelled
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "USER_CANCELLED", "key cancel -> USER_CANCELLED")
    (rig, a) = fresh(); rig.key.failure = StudioKeychainSignerError.signature
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "SIGNING_FAILED", "key failure -> SIGNING_FAILED")
    check(!rig.signer.hasSigned, "failed signing does not count as signed")
}

func testLimits() {
    let rig = Rig()
    let big = "{\"pad\":\"" + String(repeating: "x", count: 65_536) + "\"}"
    check(code { _ = try rig.signer.authorize(proposalPayload: big, proposalDigest: sha(big)) } == "INPUT_TOO_LARGE", "P over 64 KiB")
    // exactly at limit passes the size gate (then fails parsing, proving size is not the reason)
    let atLimit = "{\"pad\":\"" + String(repeating: "x", count: 65_536 - 10) + "\"}"
    check(atLimit.utf8.count == 65_536 && code { _ = try rig.signer.authorize(proposalPayload: atLimit, proposalDigest: sha(atLimit)) } == "INVALID_REQUEST", "P at 64 KiB passes size gate")
    var (r2, a) = fresh()
    check(signCode(r2, a, goodReceipt + String(repeating: " ", count: 4096), goodEnvelope) == "INPUT_TOO_LARGE", "R over 4 KiB")
    (r2, a) = fresh()
    check(signCode(r2, a, goodReceipt, goodEnvelope + String(repeating: " ", count: 4096)) == "INPUT_TOO_LARGE", "E over 4 KiB")
    // multibyte counts as bytes
    (r2, a) = fresh()
    check(signCode(r2, a, String(repeating: "é", count: 2049), goodEnvelope) == "INPUT_TOO_LARGE", "limit counted in UTF-8 bytes")
}

// MARK: protocol end to end

func line(_ obj: [String: Any]) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), as: UTF8.self)
}
func parse(_ s: String) -> [String: Any] { try! JSONSerialization.jsonObject(with: Data(s.utf8)) as! [String: Any] }
let F = StudioPresenceProtocol.format

func testProtocol() {
    let rig = Rig()
    var inputs = [
        line(["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": proposalDigest]),
        "",
        "garbage{",
        line(["format": "other", "op": "authorize"]),
        line(["format": F, "op": "dance"]),
        line(["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": String(repeating: "0", count: 64)]),
    ]
    var out: [String] = []
    var idx = 0
    func next() -> String? {
        if idx == inputs.count { return nil }
        defer { idx += 1 }
        return inputs[idx]
    }
    // phase 1: authorize + junk
    StudioPresenceProtocol.run(input: next, output: { out.append($0) }, signer: rig.signer)
    check(out.count == 5, "one response per non-empty line")
    let a = parse(out[0])
    check(a["ok"] as? Bool == true && a["format"] as? String == F && (a["authorization_id"] as? String)?.count == 32 && a["digest_prefix"] as? String == String(proposalDigest.prefix(12)), "authorize ok")
    check(parse(out[1])["code"] as? String == "INVALID_REQUEST" && parse(out[1])["ok"] as? Bool == false, "garbage -> INVALID_REQUEST")
    check(parse(out[2])["code"] as? String == "INVALID_REQUEST", "wrong format")
    check(parse(out[3])["code"] as? String == "INVALID_REQUEST", "unknown op")
    check(parse(out[4])["code"] as? String == "DIGEST_MISMATCH", "digest mismatch over protocol")
    // phase 2: sign succeeds; later lines are not served
    let id = a["authorization_id"] as! String
    inputs = [line(["format": F, "op": "sign", "authorization_id": id, "receipt_input": goodReceipt, "envelope": goodEnvelope]),
              line(["format": F, "op": "sign", "authorization_id": id, "receipt_input": goodReceipt, "envelope": goodEnvelope])]
    idx = 0; out = []
    StudioPresenceProtocol.run(input: next, output: { out.append($0) }, signer: rig.signer)
    check(out.count == 1, "loop ends after the first signature")
    let s = parse(out[0])
    check(s["ok"] as? Bool == true && s["signature_digest"] as? String == sha(goodEnvelope) && (s["signature"] as? String)?.count == 86, "sign ok")
    if let sigText = s["signature"] as? String, let raw = b64urlDecode(sigText), let sig = try? P256.Signing.ECDSASignature(rawRepresentation: raw) {
        check(rig.key.key.publicKey.isValidSignature(sig, for: Data(sha(goodEnvelope).utf8)), "protocol signature verifies")
    } else { check(false, "protocol signature decodes") }
    // oversize line
    let huge = line(["format": F, "op": "sign", "pad": String(repeating: "x", count: 300_000)])
    check(parse(StudioPresenceProtocol.respond(to: huge, signer: Rig().signer))["code"] as? String == "INPUT_TOO_LARGE", "oversize line")
    // mock presence failure surfaces as a stable code
    let r2 = Rig(); r2.evaluator.result = .failure(StudioPresenceError(.userCancelled))
    let c = parse(StudioPresenceProtocol.respond(to: line(["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": proposalDigest]), signer: r2.signer))
    check(c["code"] as? String == "USER_CANCELLED", "cancel over protocol")
}

func testLAMapping() {
    check(StudioLAPresenceEvaluator.map(nil).code == .presenceUnavailable, "nil error -> unavailable")
    check(StudioLAPresenceEvaluator.map(NSError(domain: "x", code: 1)).code == .presenceUnavailable, "foreign error -> unavailable")
}

// MARK: B2 - strict JSON, duplicate keys, version binding, E7 tags

func scanOK(_ t: String) -> Bool { (try? StudioStrictJSON.validate(t)) != nil }

func testStrictJSON() {
    let good = ["{}", "[]", "{\"a\":1}", " {\"a\" : [1, -2, 3.5, 1e5, 1E-2, true, false, null, \"x\"] } \n", "{\"a\":{\"b\":{\"c\":1}}}",
                "{\"a\":{\"x\":1},\"b\":{\"x\":2}}", "{\"a\":[{\"x\":1},{\"x\":2}]}", "{\"a\":\"\\u0000\"}", "{\"a\":\"\\ud83d\\ude00\"}", "{\"é\":1,\"e\":2}",
                "{\"a\":0}", "{\"a\":-1}", "{\"a\":0.0}", "{\"A\":1,\"a\":2}", "{\"a\":\"\\/\\\\\\\"\\b\\f\\n\\r\\t\"}"]
    for t in good { check(scanOK(t), "scanner accepts \(t)") }
    let bad: [(String, String)] = [
        ("", "empty"), ("   ", "blank"), ("{", "open object"), ("{\"a\":1", "unterminated"), ("{\"a\":1}x", "trailing garbage"), ("{\"a\":1}{\"b\":2}", "two values"),
        ("{\"a\":1,}", "trailing comma object"), ("[1,]", "trailing comma array"), ("{a:1}", "bare key"), ("{'a':1}", "single quotes"),
        ("{\"a\":01}", "leading zero"), ("{\"a\":+1}", "plus sign"), ("{\"a\":.5}", "bare fraction"), ("{\"a\":1.}", "bare dot"), ("{\"a\":1e}", "bare exponent"),
        ("{\"a\":-0}", "negative zero"), ("{\"a\":-}", "bare minus"), ("{\"a\":NaN}", "NaN"), ("{\"a\":tru}", "bad literal"),
        ("\u{FEFF}{}", "BOM"), ("{\"a\":1}\u{0B}", "vertical tab"), ("{\"a\":\"x\u{0}y\"}", "raw NUL in value"), ("{\"a\u{0}\":1}", "raw NUL in key"),
        ("{\"a\":\"x\ty\"}", "raw tab in string"), ("{\"a\":\"\\x\"}", "bad escape"), ("{\"a\":\"\\u12\"}", "short unicode escape"), ("{\"a\":\"\\u12zz\"}", "bad hex"),
        ("{\"a\":\"\\ud800\"}", "lone high surrogate"), ("{\"a\":\"\\udc00\"}", "lone low surrogate"), ("{\"a\":\"\\ud800x\"}", "high surrogate then char"),
        ("{\"a\":\"\\ud800\\u0041\"}", "high surrogate then non-low"), ("{\"a\":\"\\udc00\\ud800\"}", "reversed pair"), ("{\"\\ud800\":1}", "lone surrogate in key"),
        ("{\"\\u0000\":1}", "NUL escape in key"),
        ("{\"a\":1,\"a\":2}", "duplicate"), ("{\"a\":1,\"a\":1}", "duplicate same value"),
        ("{\"fact_id\":1,\"fact\\u005fid\":2}", "duplicate via \\u005f"), ("{\"fact_id\":1,\"\\u0066act_id\":2}", "duplicate via leading escape"),
        ("{\"a/b\":1,\"a\\/b\":2}", "duplicate via \\/"), ("{\"\\ud83d\\ude00\":1,\"\u{1F600}\":2}", "duplicate surrogate pair vs raw"),
        ("{\"\\ud83d\\ude00\":1,\"\\uD83D\\uDE00\":2}", "duplicate pair case of hex"), ("{\"A\":1,\"\\u0041\":2}", "duplicate \\u0041"),
        ("{\"\\u00e9\":1,\"e\u{301}\":2}", "canonically equivalent keys"),
        ("{\"o\":{\"a\":1,\"a\":2}}", "nested duplicate"), ("{\"o\":[{\"a\":1},{\"b\":1,\"b\":2}]}", "duplicate inside array element"),
        ("[[{\"k\":{\"x\":1,\"\\u0078\":2}}]]", "deep duplicate via escape"),
    ]
    for (t, name) in bad { check(!scanOK(t), "scanner rejects \(name)") }
    // depth limit
    let deepOK = String(repeating: "[", count: 32) + String(repeating: "]", count: 32)
    let deepBad = String(repeating: "[", count: 33) + String(repeating: "]", count: 33)
    check(scanOK(deepOK), "depth 32 accepted"); check(!scanOK(deepBad), "depth 33 rejected")
    // invalid UTF-8 bytes at Data level
    check((try? StudioStrictJSON.validate(Data([0x7B, 0x22, 0x61, 0x22, 0x3A, 0x22, 0xC3, 0x28, 0x22, 0x7D]))) == nil, "invalid UTF-8 rejected")
    check((try? StudioStrictJSON.validate(Data([0x7B, 0x22, 0x61, 0x22, 0x3A, 0x22, 0xED, 0xA0, 0x80, 0x22, 0x7D]))) == nil, "raw encoded surrogate rejected")
    check((try? StudioStrictJSON.validate(Data([0x7B, 0x22, 0x61, 0x22, 0x3A, 0x22, 0xC3, 0xA9, 0x22, 0x7D]))) != nil, "valid raw UTF-8 accepted")
    check((try? StudioStrictJSON.validate(Data([0x7B, 0x00, 0x7D]))) == nil, "raw NUL outside string rejected")
}

func testDuplicateKeysInSigner() {
    // P: top-level, nested, and escaped-equivalent duplicates, with a VALID digest so only the key check can refuse.
    let rig = Rig()
    let base = proposalPayload
    let pDup: [(String, String)] = [
        ("top-level", String(base.dropLast()) + ",\"fact_id\":\"fact-other\"}"),
        ("escaped", String(base.dropLast()) + ",\"fact\\u005fid\":\"fact-other\"}"),
        ("nested", String(base.dropLast()) + ",\"meta\":{\"a\":1,\"a\":2}}"),
        ("nested escaped", String(base.dropLast()) + ",\"meta\":{\"a\":{\"\\/\":1,\"/\":2}}}"),
        ("lone surrogate", String(base.dropLast()) + ",\"meta\":\"\\ud800\"}"),
        ("raw NUL", String(base.dropLast()) + ",\"meta\":\"\u{0}\"}"),
    ]
    for (name, p) in pDup { check(code { _ = try rig.signer.authorize(proposalPayload: p, proposalDigest: sha(p)) } == "INVALID_REQUEST", "P \(name) -> INVALID_REQUEST") }
    check(rig.evaluator.reasons.isEmpty, "no prompt for duplicate-key P")
    let pOK = String(base.dropLast()) + ",\"meta\":{\"a\":1,\"b\":{\"a\":2}}}"
    check((try? rig.signer.authorize(proposalPayload: pOK, proposalDigest: sha(pOK))) != nil, "same key at different nesting levels is fine")

    // R and E: valid chain hash/digest, only the duplicate differs.
    func rDup(_ extra: String) -> String { String(goodReceipt.dropLast()) + extra + "}" }
    for (name, extra) in [("R top-level", ",\"version\":1"), ("R escaped", ",\"ver\\u0073ion\":1"), ("R actor", ",\"actor\":\"x\"")] {
        let (r, a) = fresh()
        let rt = rDup(extra)
        check(signCode(r, a, rt, envelopeText(chain: sha(rt))) == "INVALID_REQUEST", "\(name) duplicate -> INVALID_REQUEST")
        check(r.key.messages.isEmpty, "\(name): nothing signed")
    }
    for (name, extra) in [("E top-level", ",\"version\":1"), ("E escaped", ",\"fact\\u005fid\":\"fact-demo-1\"")] {
        let (r, a) = fresh()
        check(signCode(r, a, goodReceipt, String(goodEnvelope.dropLast()) + extra + "}") == "INVALID_REQUEST", "\(name) duplicate -> INVALID_REQUEST")
    }
    // protocol request: top-level duplicate, escaped duplicate, nested duplicate, all refused before any dispatch
    let r2 = Rig()
    let reqs = [
        "{\"format\":\"\(F)\",\"op\":\"authorize\",\"op\":\"authorize\",\"proposal_payload\":\"x\",\"proposal_digest\":\"y\"}",
        "{\"format\":\"\(F)\",\"op\":\"authorize\",\"o\\u0070\":\"sign\"}",
        "{\"format\":\"\(F)\",\"op\":\"authorize\",\"x\":{\"a\":1,\"a\":2}}",
        "{\"format\":\"\(F)\",\"op\":\"authorize\",\"proposal_payload\":\(StudioJSON_literal(proposalPayload)),\"proposal_digest\":\"\(proposalDigest)\",\"proposal_payload\":\"other\"}",
    ]
    for (i, q) in reqs.enumerated() {
        let out = parse(StudioPresenceProtocol.respond(to: q, signer: r2.signer))
        check(out["ok"] as? Bool == false && out["code"] as? String == "INVALID_REQUEST", "request duplicate #\(i) -> INVALID_REQUEST")
    }
    check(r2.evaluator.reasons.isEmpty, "no prompt for duplicate-key requests")
    // last-wins would succeed here: a valid authorize with op duplicated as "sign" first
    let dupOp = "{\"format\":\"\(F)\",\"op\":\"sign\",\"op\":\"authorize\",\"proposal_payload\":\(StudioJSON_literal(proposalPayload)),\"proposal_digest\":\"\(proposalDigest)\"}"
    let cleanOp = "{\"format\":\"\(F)\",\"op\":\"authorize\",\"proposal_payload\":\(StudioJSON_literal(proposalPayload)),\"proposal_digest\":\"\(proposalDigest)\"}"
    let r3 = Rig()
    check(parse(StudioPresenceProtocol.respond(to: cleanOp, signer: r3.signer))["ok"] as? Bool == true, "positive control: hand-built request without duplicate is accepted")
    let r4 = Rig()
    check(parse(StudioPresenceProtocol.respond(to: dupOp, signer: r4.signer))["code"] as? String == "INVALID_REQUEST" && r4.evaluator.reasons.isEmpty, "duplicate op refused although last-wins would authorize")
    let okReq = line(["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": proposalDigest])
    check(parse(StudioPresenceProtocol.respond(to: okReq, signer: r2.signer))["ok"] as? Bool == true, "well-formed request still accepted")
}

func StudioJSON_literal(_ s: String) -> String {
    String(decoding: try! JSONSerialization.data(withJSONObject: [s], options: [.withoutEscapingSlashes]), as: UTF8.self).dropFirst().dropLast().description
}

func proposal(expected: String, op: String = "put") -> String {
    let content = op == "put" ? ",\"content\":\"The demo bakery opens at 7.\"" : ""
    return "{\"owner_id\":\"\(owner)\",\"collection\":\"\(collection)\",\"request_id\":\"\(requestId)\",\"fact_id\":\"\(factId)\",\"operation\":\"\(op)\",\"expected_version\":\(expected)\(content)}"
}

func testVersionBinding() {
    // sign with P.expected_version = n and R/E version text v; returns the sign result code (nil = signed).
    func trySign(expected: Int, version: String, op: String = "put") -> String? {
        let p = proposal(expected: String(expected), op: op)
        let rig = Rig()
        let a = try! rig.signer.authorize(proposalPayload: p, proposalDigest: sha(p))
        let r = receiptText(digest: sha(p), op: op, version: version)
        let vInt = Int(version) ?? 1
        return signCode(rig, a, r, envelopeText(chain: sha(r), version: vInt, ops: op))
    }
    check(trySign(expected: 0, version: "1") == nil, "expected 0 -> version 1 signs")
    check(trySign(expected: 4, version: "5") == nil, "expected 4 -> version 5 signs")
    check(trySign(expected: 4, version: "5", op: "delete") == nil, "delete: version = expected + 1")
    check(trySign(expected: 4, version: "4") == "RECEIPT_MISMATCH", "version +0 refused")
    check(trySign(expected: 4, version: "6") == "RECEIPT_MISMATCH", "version +2 refused")
    check(trySign(expected: 0, version: "2") == "RECEIPT_MISMATCH", "expected 0 -> version 2 refused")
    check(trySign(expected: 4, version: "3") == "RECEIPT_MISMATCH", "version below expected refused")
    check(trySign(expected: 4, version: "4", op: "delete") == "RECEIPT_MISMATCH", "delete +0 refused")
    check(trySign(expected: 4, version: "7", op: "delete") == "RECEIPT_MISMATCH", "delete +3 refused")
    check(trySign(expected: 9_007_199_254_740_989, version: "9007199254740990") == nil, "largest safe expected - 1 signs")
    check(trySign(expected: 9_007_199_254_740_990, version: "9007199254740991") == nil, "largest accepted expected signs")
    check(trySign(expected: 9_007_199_254_740_990, version: "9007199254740990") == "RECEIPT_MISMATCH", "large version +0 refused")
    // wrong types for R.version, with a matching E.version text so the type check is what refuses
    for (name, v) in [("string", "\"1\""), ("bool", "true"), ("float", "1.0"), ("exponent", "1e0"), ("null", "null"), ("negative", "-1"), ("zero", "0"), ("beyond 2^53", "9007199254740992"), ("beyond Int64", "99999999999999999999")] {
        let p = proposal(expected: "0"), rig = Rig()
        let a = try! rig.signer.authorize(proposalPayload: p, proposalDigest: sha(p))
        let r = receiptText(digest: sha(p), version: v)
        let e = envelopeText(chain: sha(r)).replacingOccurrences(of: "\"version\":1", with: "\"version\":\(v)")
        check(signCode(rig, a, r, e) == "INVALID_REQUEST", "R.version \(name) -> INVALID_REQUEST")
    }
    // expected_version types in P (authorize refuses before any prompt)
    let rig = Rig()
    for (name, v) in [("negative", "-1"), ("float", "1.5"), ("float zero", "0.0"), ("exponent", "1e0"), ("bool", "true"), ("string", "\"0\""), ("null", "null"), ("negative zero", "-0"),
                      ("beyond 2^53", "9007199254740993"), ("2^53-1 (next overflows the safe range)", "9007199254740991"), ("beyond Int64", "99999999999999999999"),
                      ("Int64.min", "-9223372036854775808"), ("Int64.max", "9223372036854775807"), ("2^64", "18446744073709551616")] {
        let p = proposal(expected: v)
        check(code { _ = try rig.signer.authorize(proposalPayload: p, proposalDigest: sha(p)) } == "INVALID_REQUEST", "P.expected_version \(name) -> INVALID_REQUEST")
    }
    check(rig.evaluator.reasons.isEmpty, "no prompt for invalid expected_version")
    let pMax = proposal(expected: "9007199254740990")
    check((try? rig.signer.authorize(proposalPayload: pMax, proposalDigest: sha(pMax))) != nil, "expected 2^53-2 accepted")
}

// E7: tag selection with mock lookups only (no Keychain call).
func testTagSelection() {
    typealias L = StudioKeyLookup<String>
    func pick(_ c: L, _ l: L) -> String {
        do { let s = try StudioKeyTagPolicy.select(current: c, legacy: l); return "\(s.key)|\(s.usedLegacyTag ? "legacy" : "current")" }
        catch let e as StudioKeychainSignerError { return "ERR:\(e)" } catch { return "OTHER" }
    }
    check(StudioKeyTagPolicy.currentPrefix == "org.shared-memory-mcp.attestation.", "new neutral prefix")
    check(StudioKeyTagPolicy.legacyPrefix == "it.masitto.shared-memory.attestation.", "legacy prefix kept for lookup")
    check(StudioKeychainSigner.tagPrefix == StudioKeyTagPolicy.currentPrefix, "createKey tag prefix is the new one")
    check(StudioKeyTagPolicy.currentPrefix != StudioKeyTagPolicy.legacyPrefix && !StudioKeyTagPolicy.currentPrefix.contains("masitto"), "prefixes differ, new one is neutral")
    check(pick(.found("new"), .notFound) == "new|current", "only new -> new")
    check(pick(.notFound, .found("old")) == "old|legacy", "only legacy -> legacy")
    check(pick(.notFound, .notFound) == "ERR:keyNotFound", "none -> keyNotFound")
    check(pick(.found("new"), .found("old")) == "ERR:ambiguousTag", "both -> ambiguousTag, no implicit choice")
    check(pick(.failed(.userCancelled), .found("old")) == "ERR:userCancelled", "failed new lookup never falls back to legacy")
    check(pick(.failed(.interactionNotAllowed), .notFound) == "ERR:interactionNotAllowed", "failed new, legacy absent -> error")
    check(pick(.found("new"), .failed(.keyNotFound)) == "ERR:keyNotFound", "legacy probe failed -> fail closed, new key not used")
    check(pick(.notFound, .failed(.interactionNotAllowed)) == "ERR:interactionNotAllowed", "legacy lookup error surfaces")
    // createKey precondition
    func create(_ c: L, _ l: L) -> String {
        do { try StudioKeyTagPolicy.requireNoExistingKey(current: c, legacy: l); return "ok" }
        catch let e as StudioKeychainSignerError { return "ERR:\(e)" } catch { return "OTHER" }
    }
    check(create(.notFound, .notFound) == "ok", "create: nothing exists")
    check(create(.found("n"), .notFound) == "ERR:keyExists", "create: new exists")
    check(create(.notFound, .found("o")) == "ERR:keyExists", "create: legacy exists (would be ambiguous later)")
    check(create(.found("n"), .found("o")) == "ERR:keyExists", "create: both exist")
    check(create(.failed(.keyNotFound), .notFound) == "ERR:keyNotFound", "create: failed lookup refuses")
    // several keys under ONE tag are ambiguous, never silently picked
    check(StudioKeyTagPolicy.classify(matchCount: 0) == .notFound, "0 matches -> absent")
    check(StudioKeyTagPolicy.classify(matchCount: 1) == .success, "1 match -> usable")
    check(StudioKeyTagPolicy.classify(matchCount: 2) == .failure(.ambiguousTag), "2 matches under one tag -> ambiguousTag")
    check(StudioKeyTagPolicy.classify(matchCount: 5) == .failure(.ambiguousTag), "many matches -> ambiguousTag")
    check(pick(.failed(.ambiguousTag), .notFound) == "ERR:ambiguousTag" && pick(.notFound, .failed(.ambiguousTag)) == "ERR:ambiguousTag", "duplicate under one tag surfaces from select")
    // OSStatus classification (pure)
    check(StudioKeyTagPolicy.classify(status: errSecSuccess) == .success, "status success")
    check(StudioKeyTagPolicy.classify(status: errSecItemNotFound) == .notFound, "status not found")
    check(StudioKeyTagPolicy.classify(status: errSecUserCanceled) == .failure(.userCancelled), "status cancel")
    check(StudioKeyTagPolicy.classify(status: errSecInteractionNotAllowed) == .failure(.interactionNotAllowed), "status interaction")
    check(StudioKeyTagPolicy.classify(status: errSecMissingEntitlement) == .failure(.keyNotFound), "other status is an error, not 'absent'")
    check(StudioKeyTagPolicy.classify(status: errSecAuthFailed) == .failure(.keyNotFound), "auth failed is an error, not 'absent'")
    // the production signing key maps a key error to SIGNING_FAILED (existing code), never to a different key
    let (rig, a) = fresh(); rig.key.failure = StudioKeychainSignerError.ambiguousTag
    check(signCode(rig, a, goodReceipt, goodEnvelope) == "SIGNING_FAILED", "ambiguous tag -> SIGNING_FAILED")
}

// MARK: B3 - key fingerprint (P1) and effective expiry (P2)

// Expected values computed independently with `node` (src/memory/attestation.mjs publicKeyFingerprint, read-only):
//   G (private scalar 1): x=axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY y=T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU
let fingerprintG = "c71d01700fb0328870f1ab580c939eea9786328764946db04470655c732f9743"
//   x=S-sWtdTzKLbahubQOEbraQfp3mCLxo7HDyk-NcsmmBI y=TXycLjqf9AyBtCR6SytRjXKxB5qQkQtYI6lq9ICmGwI
let x963Vector2 = "044beb16b5d4f328b6da86e6d03846eb6907e9de608bc68ec70f293e35cb2698124d7c9c2e3a9ff40c81b4247a4b2b518d72b1079a90910b5823a96af480a61b02"
let fingerprintVector2 = "9e4cc4991da70d5c974cc1fb57c57feef5afceb9705068ce57529c5f70c63ec5"
let scalarOne = Data(repeating: 0, count: 31) + Data([1])

func testFingerprint() {
    let g = try! P256.Signing.PrivateKey(rawRepresentation: scalarOne).publicKey.x963Representation
    check(StudioKeyFingerprint.of(x963: g) == fingerprintG, "fingerprint of generator point = node vector")
    check(StudioKeyFingerprint.of(x963: hex(x963Vector2)) == fingerprintVector2, "fingerprint of vector 2 = node vector")
    check(fingerprintG != fingerprintVector2, "different keys -> different fingerprints")
    // invalid points
    check(StudioKeyFingerprint.of(x963: Data()) == nil, "empty")
    check(StudioKeyFingerprint.of(x963: g.dropFirst()) == nil, "64 bytes (no prefix)")
    check(StudioKeyFingerprint.of(x963: Data([0x02]) + g.subdata(in: 1..<33)) == nil, "compressed 33 bytes")
    check(StudioKeyFingerprint.of(x963: Data([0x02]) + g.subdata(in: 1..<65)) == nil, "wrong prefix 0x02 with 65 bytes")
    check(StudioKeyFingerprint.of(x963: g + Data([0])) == nil, "66 bytes")
    check(StudioKeyFingerprint.of(x963: Data([0x04]) + Data(repeating: 0, count: 64)) == nil, "all-zero point")
    var off = g; off[64] ^= 0x01
    check(StudioKeyFingerprint.of(x963: off) == nil, "65 bytes 0x04 but not on the curve")
    check(StudioKeyFingerprint.of(x963: Data([0x04]) + Data(repeating: 0xFF, count: 64)) == nil, "coordinates >= p")

    // authorize reports the fingerprint of the key that will sign (same key, scalar 1) and it matches the node vector
    let rig = Rig(key: SoftwareKey(try! P256.Signing.PrivateKey(rawRepresentation: scalarOne)))
    let a = try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    check(a.keyFingerprint == fingerprintG, "authorize fingerprint = independent vector")
    let sig = try? rig.signer.sign(authorizationID: a.id, receiptInput: goodReceipt, envelope: goodEnvelope)
    check(sig != nil, "signature produced by the fingerprinted key")
    check(rig.key.resolveCount == 1, "key resolved exactly once across authorize + sign (got \(rig.key.resolveCount))")
}

func testFingerprintBinding() {
    // the fingerprint comes from the signing key, not from the request: extra fields are REFUSED (INVALID_REQUEST), no prompt
    let rig = Rig()
    let base: [String: Any] = ["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": proposalDigest]
    for extra in ["key_fingerprint", "public_key_jwk", "key_id", "x", "expires_at_ms", "ttl"] {
        var req = base; req[extra] = fingerprintVector2
        let r = parse(StudioPresenceProtocol.respond(to: line(req), signer: rig.signer))
        check(r["ok"] as? Bool == false && r["code"] as? String == "INVALID_REQUEST", "extra authorize field \(extra) refused")
    }
    check(rig.evaluator.reasons.isEmpty && rig.key.resolveCount == 0, "refused request: no prompt and no key resolution")
    // a request without extras returns the fingerprint of the real key
    let ok = parse(StudioPresenceProtocol.respond(to: line(base), signer: rig.signer))
    check(ok["key_fingerprint"] as? String == StudioKeyFingerprint.of(x963: rig.key.key.publicKey.x963Representation), "fingerprint derived from the signing key")

    // exact response shape: format, ok, authorization_id, digest_prefix, expires_at_ms, key_fingerprint; nothing else
    check(Set(ok.keys) == ["format", "ok", "authorization_id", "digest_prefix", "expires_at_ms", "key_fingerprint"], "authorize response keys exact: \(ok.keys.sorted())")
    check(ok["ok"] as? Bool == true && ok["format"] as? String == F, "ok/format")
    check((ok["key_fingerprint"] as? String).map { StudioPresenceText.isHex64($0) } == true, "fingerprint 64 lowercase hex")
    check(ok["expires_at_ms"] is Int || ok["expires_at_ms"] is NSNumber, "expires_at_ms numeric")
    check((ok["expires_at_ms"] as? Int) == StudioPresenceExpiry.ms(rig.clock.now.addingTimeInterval(120)), "expires_at_ms = now + ttl (no presence delay)")
    // the sign response keeps its old shape
    let id = ok["authorization_id"] as! String
    let s = parse(StudioPresenceProtocol.respond(to: line(["format": F, "op": "sign", "authorization_id": id, "receipt_input": goodReceipt, "envelope": goodEnvelope]), signer: rig.signer))
    check(Set(s.keys) == ["format", "ok", "signature", "signature_digest"], "sign response unchanged")

    // a signature made by a different key than the fingerprinted one is never returned
    let rig2 = Rig(); rig2.key.signWith = P256.Signing.PrivateKey()
    let a2 = try! rig2.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    check(signCode(rig2, a2, goodReceipt, goodEnvelope) == "SIGNING_FAILED" && !rig2.signer.hasSigned, "signature from another key refused")
    // two different keys -> two different fingerprints
    let r3 = Rig(), r4 = Rig()
    let f3 = try! r3.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest).keyFingerprint
    let f4 = try! r4.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest).keyFingerprint
    check(f3 != f4, "different keys, different fingerprints")
}

func testUnresolvableKeyNoPrompt() {
    // resolution failure -> SIGNING_FAILED, no prompt, session invalidated, nothing pending
    var rig = Rig(); rig.key.resolveFailure = StudioKeychainSignerError.keyNotFound
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "SIGNING_FAILED", "unresolvable key -> SIGNING_FAILED")
    check(rig.evaluator.reasons.isEmpty, "unresolvable key: no presence prompt")
    check(rig.evaluator.sessions.count == 1 && rig.evaluator.sessions[0].invalidated, "unresolvable key: session invalidated")
    check(signCode(rig, dummyAuth("x"), goodReceipt, goodEnvelope) == "INVALID_REQUEST", "nothing pending after failure")
    let r = parse(StudioPresenceProtocol.respond(to: line(["format": F, "op": "authorize", "proposal_payload": proposalPayload, "proposal_digest": proposalDigest]), signer: rig.signer))
    check(r["ok"] as? Bool == false && r["code"] as? String == "SIGNING_FAILED" && Set(r.keys) == ["ok", "format", "code"], "error shape unchanged")
    // invalid public points -> same
    let g = try! P256.Signing.PrivateKey(rawRepresentation: scalarOne).publicKey.x963Representation
    var off = g; off[64] ^= 1
    let bad: [(String, Data)] = [("empty", Data()), ("compressed", Data([0x02]) + g.subdata(in: 1..<33)), ("64 bytes", g.dropFirst()), ("66 bytes", g + Data([0])),
                                 ("wrong prefix", Data([0x05]) + g.subdata(in: 1..<65)), ("off curve", off), ("zeros", Data([0x04]) + Data(repeating: 0, count: 64))]
    for (name, point) in bad {
        rig = Rig(); rig.key.publicOverride = point
        check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "SIGNING_FAILED", "invalid public key (\(name)) -> SIGNING_FAILED")
        check(rig.evaluator.reasons.isEmpty && rig.evaluator.sessions[0].invalidated, "invalid public key (\(name)): no prompt, session invalidated")
    }
    // input errors come first: bad digest never resolves the key
    rig = Rig()
    _ = try? rig.signer.authorize(proposalPayload: proposalPayload + " ", proposalDigest: proposalDigest)
    check(rig.key.resolveCount == 0 && rig.evaluator.sessions.isEmpty, "input checks precede key resolution")
    // user cancel happens after resolution (order: key -> presence)
    rig = Rig(); rig.evaluator.result = .failure(StudioPresenceError(.userCancelled))
    check(code { _ = try rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest) } == "USER_CANCELLED" && rig.key.resolveCount == 1 && rig.evaluator.sessions[0].invalidated, "cancel after resolution, session invalidated")
}

func testExpiryEdges() {
    // rule: expires_at_ms = floor_ms(t_presence_confirmed + 120 s); sign refuses when now_ms >= expires_at_ms
    let rig = Rig()
    let t0 = Date(timeIntervalSince1970: 1_000_000.4567)
    rig.clock.now = t0
    rig.evaluator.onConfirm = { rig.clock.now = t0.addingTimeInterval(45.1234) }   // the user takes 45 s to touch the sensor
    let a = try! rig.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    let confirmed = t0.addingTimeInterval(45.1234)
    let want = Int(((confirmed.timeIntervalSince1970 + 120) * 1000).rounded(.down))
    check(a.expiresAtMs == want, "expiry measured after presence: \(a.expiresAtMs) vs \(want)")
    check(a.expiresAtMs != StudioPresenceExpiry.ms(t0.addingTimeInterval(120)), "NOT measured from the start of authorize")
    check(Double(a.expiresAtMs) / 1000 <= confirmed.timeIntervalSince1970 + 120 + 0.000001, "reported expiry never later than confirmed + ttl")
    let E = a.expiresAtMs
    func at(_ ms: Int, _ delta: Double = 0) -> Date { Date(timeIntervalSince1970: Double(ms) / 1000 + delta) }
    // edges (each needs a fresh authorization because sign consumes it)
    func signAt(_ date: Date) -> String? {
        let r = Rig(); r.clock.now = t0
        r.evaluator.onConfirm = { r.clock.now = confirmed }
        let a = try! r.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
        check(a.expiresAtMs == E, "same expiry in the fresh rig")
        r.clock.now = date
        return signCode(r, a, goodReceipt, goodEnvelope)
    }
    check(signAt(at(E, -0.001)) == nil, "E-1 ms: accepted")
    check(signAt(at(E, -0.0005)) == nil, "E-0.5 ms (floors to E-1): accepted")
    check(signAt(at(E)) == "AUTH_EXPIRED", "exactly E: refused")
    check(signAt(at(E, 0.0004)) == "AUTH_EXPIRED", "E + 0.4 ms: refused")
    check(signAt(at(E, 0.001)) == "AUTH_EXPIRED", "E + 1 ms: refused")
    check(signAt(at(E, 60)) == "AUTH_EXPIRED", "well after: refused")
    check(signAt(confirmed.addingTimeInterval(119)) == nil, "119 s after confirmation: accepted")
    // a sub-millisecond fractional presence time must be rounded DOWN, never up
    let r2 = Rig(); let tf = Date(timeIntervalSince1970: 2_000_000.9999)
    r2.clock.now = tf
    let a2 = try! r2.signer.authorize(proposalPayload: proposalPayload, proposalDigest: proposalDigest)
    check(a2.expiresAtMs == 2_000_120_999, "fractional ms floored: \(a2.expiresAtMs)")
    // ttl default is 120 s
    check(StudioPresenceLimits.defaultTTL == 120, "default ttl 120 s")
    // ms conversion round trip never drifts by 1 ms (a drift would make the exact-E check lenient)
    var drift = 0
    for i in 0..<20000 { let ms = 1_780_000_000_000 + i * 37; if StudioPresenceExpiry.ms(StudioPresenceExpiry.date(ms: ms)) != ms { drift += 1 } }
    check(drift == 0, "ms <-> Date round trip exact (drift \(drift))")
}

// MARK: --serve (cross-language test helper)

func serve(privateScalar: String) -> Never {
    guard let d = b64urlDecode(privateScalar), let key = try? P256.Signing.PrivateKey(rawRepresentation: d) else {
        FileHandle.standardError.write(Data("bad key\n".utf8)); exit(2)
    }
    struct AutoApprove: StudioPresenceEvaluator {
        func makeSession() -> StudioPresenceSession { MockSession() }
        func confirm(_ session: StudioPresenceSession, reason: String) throws {}
    }
    let signer = StudioPresenceSigner(evaluator: AutoApprove(), key: SoftwareKey(key))
    StudioPresenceProtocol.run(input: { readLine(strippingNewline: true) }, output: { print($0); fflush(stdout) }, signer: signer)
    exit(0)
}

let args = CommandLine.arguments
if args.count == 3 && args[1] == "--serve" { serve(privateScalar: args[2]) }

testDER(); testSanitize(); testHappyPath(); testAuthorizeMismatches(); testReasonSanitization()
testSignMismatches(); testLifecycle(); testLimits(); testProtocol(); testLAMapping()
testStrictJSON(); testDuplicateKeysInSigner(); testVersionBinding(); testTagSelection()
testFingerprint(); testFingerprintBinding(); testUnresolvableKeyNoPrompt(); testExpiryEdges()
print(failures == 0 ? "ALL PASS (\(checks) checks)" : "\(failures) FAILED of \(checks) checks")
exit(failures == 0 ? 0 : 1)
