// Manual rehearsal only. Fixture.name is generated once at build time.
// The custodian retains the exact created reference until its private pipe
// closes. No command accepts a cleanup target or an arbitrary Keychain tag.
import Foundation
import LocalAuthentication
import Security
import CryptoKit
import Darwin

enum Check: Error { case lookup, ambiguous, token, tagMismatch, size, acl, keyMismatch, cleanup }
let tag = Data((StudioKeyTagPolicy.currentPrefix + Fixture.name).utf8)

func describe(_ key: SecKey) throws -> Data {
    // Storage metadata (in particular the application tag) belongs to the
    // Keychain item and need not be returned by SecKeyCopyAttributes.
    let context = LAContext()
    context.interactionNotAllowed = true
    let query: [String: Any] = [
        kSecClass as String: kSecClassKey,
        kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrApplicationTag as String: tag,
        kSecUseDataProtectionKeychain as String: true,
        kSecUseAuthenticationContext as String: context,
        kSecMatchLimit as String: kSecMatchLimitAll,
        kSecReturnAttributes as String: true,
        kSecReturnRef as String: true
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let rows = item as? [[String: Any]] else {
        fputs("Metadata lookup OSStatus \(status)\n", stderr)
        throw Check.lookup
    }
    guard rows.count == 1, let attrs = rows.first else { throw Check.ambiguous }
    guard attrs[kSecAttrApplicationTag as String] as? Data == tag else { throw Check.tagMismatch }
    guard let ref = attrs[kSecValueRef as String] as AnyObject?,
          CFGetTypeID(ref) == SecKeyGetTypeID() else { throw Check.lookup }
    let stored = unsafeDowncast(ref, to: SecKey.self)
    let properties = SecKeyCopyAttributes(stored) as? [String: Any]
    func attribute(_ name: CFString) -> Any? { attrs[name as String] ?? properties?[name as String] }
    guard attribute(kSecAttrTokenID) as? String == kSecAttrTokenIDSecureEnclave as String else { throw Check.token }
    guard attribute(kSecAttrKeySizeInBits) as? Int == 256 else { throw Check.size }
    guard attribute(kSecAttrAccessControl) != nil else { throw Check.acl }
    let jwk = try StudioKeychainSigner.publicJWK(for: key)
    guard try StudioKeychainSigner.publicJWK(for: stored) == jwk else { throw Check.keyMismatch }
    let bytes = try JSONSerialization.data(withJSONObject: jwk, options: [.sortedKeys, .withoutEscapingSlashes])
    let fingerprint = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    return try JSONSerialization.data(withJSONObject: ["jwk": jwk, "fingerprint": fingerprint])
}

func removeCreatedKey(_ key: SecKey) throws {
    let context = LAContext()
    context.interactionNotAllowed = true
    let query: [String: Any] = [
        kSecClass as String: kSecClassKey,
        kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrApplicationTag as String: tag,
        kSecUseAuthenticationContext as String: context
    ]
    var deletion = query
    deletion[kSecValueRef as String] = key
    let status = SecItemDelete(deletion as CFDictionary)
    guard status == errSecSuccess,
          SecItemCopyMatching(query as CFDictionary, nil) == errSecItemNotFound else {
        fputs("STOP: cleanup not confirmed (OSStatus \(status)).\n", stderr)
        throw Check.cleanup
    }
}

func checkAbsent() throws {
    let context = LAContext()
    context.interactionNotAllowed = true
    for dp in [false, true] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecUseDataProtectionKeychain as String: dp,
            kSecUseAuthenticationContext as String: context
        ]
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        guard status == errSecItemNotFound else {
            fputs("STOP: cannot confirm absence (OSStatus \(status)).\n", stderr)
            throw Check.cleanup
        }
    }
}

func provision() throws {
    // Let the parent's pipe closing initiate cleanup on terminal interruption.
    signal(SIGINT, SIG_IGN)
    signal(SIGHUP, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let probe = LAContext()
    guard probe.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
          probe.biometryType == .touchID else { throw StudioKeychainSignerError.interactionNotAllowed }
    probe.invalidate()
    let key = try StudioKeychainSigner.createKey(name: Fixture.name)
    var result: Int32 = 0
    do {
        let line = try describe(key)
        FileHandle.standardOutput.write(line + Data([10]))
        // EOF also requests teardown if the launcher exits early.
        _ = readLine()
    } catch {
        fputs("STOP: created key validation: \(error)\n", stderr)
        result = 1
    }
    try removeCreatedKey(key)
    exit(result)
}

let args = Array(CommandLine.arguments.dropFirst())
guard isatty(STDIN_FILENO) == 0 else { exit(64) }
do {
    switch args {
    case ["check-absent"]:
        try checkAbsent()
    case ["provision"]:
        signal(SIGPIPE, SIG_IGN)
        try provision()
    case ["inspect"]:
        let context = LAContext()
        context.interactionNotAllowed = true
        let key = try StudioKeychainSigner.loadKey(name: Fixture.name, context: context)
        FileHandle.standardOutput.write(try describe(key))
    case ["--key-name", Fixture.name]:
        exit(PresenceHelperCLI.run(arguments: args) { name in
            StudioPresenceSigner(evaluator: StudioLAPresenceEvaluator(), key: StudioSecureEnclaveSigningKey(name: name))
        })
    default: exit(64)
    }
} catch {
    fputs("STOP: \(error)\n", stderr)
    exit(1)
}
