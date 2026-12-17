import Foundation
import LocalAuthentication
import Security

/// Secure Enclave ES256 signer for receipt attestation. The P-256 private key is created inside the Secure Enclave,
/// is never exportable, and every signature needs Touch ID (biometryCurrentSet). The output matches WebCrypto ES256:
/// the message is the UTF-8 chain hash (64 hex characters) and the signature is the raw 64-byte IEEE P1363 r||s as base64url.
enum StudioKeychainSignerError: Error {
    case accessControl
    case keyCreation
    case keyNotFound
    case publicKey
    case signature
    case invalidChainHash
    case invalidDER
}

enum StudioKeychainSigner {
    static let tagPrefix = "it.masitto.shared-memory.attestation."

    private static func tag(_ name: String) -> Data { Data((tagPrefix + name).utf8) }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Creates a Secure Enclave key. Fails when biometrics are unavailable or no biometric is enrolled.
    static func createKey(name: String) throws -> SecKey {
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
        var createError: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &createError) else { throw StudioKeychainSignerError.keyCreation }
        return key
    }

    static func loadKey(name: String, context: LAContext = LAContext()) throws -> SecKey {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag(name),
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
            kSecUseAuthenticationContext as String: context
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let found = item else { throw StudioKeychainSignerError.keyNotFound }
        return (found as! SecKey)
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

    /// Signs the chain hash text with Touch ID and returns the raw 64-byte P1363 signature as base64url.
    static func sign(chainHash: String, key: SecKey) throws -> String {
        guard chainHash.utf8.count == 64, chainHash.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }) else {
            throw StudioKeychainSignerError.invalidChainHash
        }
        var error: Unmanaged<CFError>?
        guard let der = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data(chainHash.utf8) as CFData, &error) as Data? else {
            throw StudioKeychainSignerError.signature
        }
        return base64url(try rawSignature(fromDER: der))
    }

    /// ASN.1 DER SEQUENCE { INTEGER r, INTEGER s } -> r||s, each left-padded to 32 bytes.
    static func rawSignature(fromDER der: Data) throws -> Data {
        let bytes = [UInt8](der)
        var index = 0
        func length() throws -> Int {
            guard index < bytes.count else { throw StudioKeychainSignerError.invalidDER }
            let first = Int(bytes[index]); index += 1
            if first < 0x80 { return first }
            let count = first & 0x7f
            guard count >= 1, count <= 2, index + count <= bytes.count else { throw StudioKeychainSignerError.invalidDER }
            var value = 0
            for _ in 0..<count { value = (value << 8) | Int(bytes[index]); index += 1 }
            return value
        }
        func integer() throws -> [UInt8] {
            guard index < bytes.count, bytes[index] == 0x02 else { throw StudioKeychainSignerError.invalidDER }
            index += 1
            let size = try length()
            guard size > 0, index + size <= bytes.count else { throw StudioKeychainSignerError.invalidDER }
            var value = Array(bytes[index..<(index + size)])
            index += size
            while value.count > 1, value.first == 0 { value.removeFirst() }
            guard value.count <= 32 else { throw StudioKeychainSignerError.invalidDER }
            return [UInt8](repeating: 0, count: 32 - value.count) + value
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
