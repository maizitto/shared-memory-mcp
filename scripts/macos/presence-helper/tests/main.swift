// Separate executable, compiled in place of production main.swift by the JS test.
// The public fixture scalar 1 is NOT a secret and must never be used outside tests.
import CryptoKit
import Darwin
import Foundation

private final class FictionalSession: StudioPresenceSession {
    func invalidate() {}
}

private struct FictionalPresence: StudioPresenceEvaluator {
    func makeSession() -> StudioPresenceSession { FictionalSession() }
    func confirm(_ session: StudioPresenceSession, reason: String) throws {}
}

private struct FictionalKey: StudioPresenceSigningKey, StudioPresenceResolvedKey {
    let key = try! P256.Signing.PrivateKey(rawRepresentation: Data(repeating: 0, count: 31) + Data([1]))
    let name: String
    var publicKeyX963: Data { key.publicKey.x963Representation }

    func resolve(session: StudioPresenceSession) throws -> StudioPresenceResolvedKey {
        guard name == "fictional-presence" else { throw StudioPresenceError(.signingFailed) }
        return self
    }

    func signDER(message: Data, session: StudioPresenceSession) throws -> Data {
        try key.signature(for: message).derRepresentation
    }
}

exit(PresenceHelperCLI.run(arguments: Array(CommandLine.arguments.dropFirst())) { name in
    StudioPresenceSigner(evaluator: FictionalPresence(), key: FictionalKey(name: name))
})
