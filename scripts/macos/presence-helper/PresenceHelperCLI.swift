import Darwin
import Foundation

/// Read no more than one bounded frame plus one fixed-size read buffer.
/// Decode only after LF; never repair malformed UTF-8 or process partial EOF.
private struct PresenceFrameReader {
    enum Frame {
        case line(String), end, invalid, oversized
    }

    private static let chunkSize = 4096
    private var chunk = [UInt8](repeating: 0, count: Self.chunkSize)
    private var index = 0
    private var count = 0

    mutating func next() throws -> Frame {
        var bytes = Data()
        while true {
            if index == count {
                var readCount: Int
                repeat { readCount = Darwin.read(STDIN_FILENO, &chunk, Self.chunkSize) }
                while readCount < 0 && errno == EINTR
                guard readCount >= 0 else { throw POSIXError(.EIO) }
                guard readCount != 0 else { return bytes.isEmpty ? .end : .invalid }
                index = 0
                count = readCount
            }
            let byte = chunk[index]
            index += 1
            if byte == 0x0a {
                // Foundation may strip a BOM while decoding. Reject it instead
                // of accepting a different frame than the one the caller sent.
                guard !bytes.starts(with: [0xef, 0xbb, 0xbf]),
                      let line = String(data: bytes, encoding: .utf8) else { return .invalid }
                return .line(line)
            }
            guard bytes.count < StudioPresenceProtocol.maxLineBytes else { return .oversized }
            bytes.append(byte)
        }
    }
}

enum PresenceHelperCLI {
    private static func validKeyName(_ name: String) -> Bool {
        let bytes = name.utf8
        func alnum(_ byte: UInt8) -> Bool {
            (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
        }
        guard let first = bytes.first, bytes.count <= 64, alnum(first) else { return false }
        return bytes.dropFirst().allSatisfy { alnum($0) || $0 == 45 || $0 == 95 }
    }

    /// `arguments` does not include argv[0]. The trusted launcher supplies one
    /// preconfigured name; no frame or environment variable can override it.
    static func run(arguments: [String], makeSigner: (String) -> StudioPresenceSigner) -> Int32 {
        guard arguments.count == 2, arguments[0] == "--key-name", validKeyName(arguments[1])
        else { return 64 }

        var input = PresenceFrameReader()
        do {
            guard let authorize = try request(&input, op: "authorize", keys: [
                "format", "op", "proposal_payload", "proposal_digest"
            ]) else { return 0 }

            let signer = makeSigner(arguments[1])
            let authorization = StudioPresenceProtocol.respond(to: authorize, signer: signer)
            try write(authorization)
            guard object(authorization)?["ok"] as? Bool == true else { return 0 }

            guard let sign = try request(&input, op: "sign", keys: [
                "format", "op", "authorization_id", "receipt_input", "envelope"
            ]) else { return 0 }
            try write(StudioPresenceProtocol.respond(to: sign, signer: signer))
            // End after the first sign frame, even on failure. No third frame
            // is processed and B3's authorization cannot be replaced or reused.
            return 0
        } catch {
            return 74
        }
    }

    private static func object(_ line: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any]
    }

    private static func request(_ input: inout PresenceFrameReader, op: String, keys: Set<String>) throws -> String? {
        let code: StudioPresenceCode
        switch try input.next() {
        case .end: return nil
        case .oversized: code = .inputTooLarge
        case .invalid: code = .invalidRequest
        case .line(let line):
            // B3 also validates JSON. Validate here before interpreting phase
            // or field names, including escaped duplicates and invalid scalars.
            if (try? StudioStrictJSON.validate(line)) != nil, let frame = object(line),
               frame["op"] as? String == op, Set(frame.keys) == keys {
                return line
            }
            code = .invalidRequest
        }
        try write("{\"format\":\"\(StudioPresenceProtocol.format)\",\"ok\":false,\"code\":\"\(code.rawValue)\"}")
        return nil
    }

    private static func write(_ line: String) throws {
        // Write immediately to the pipe: the caller waits, with stdin open,
        // for the authorize response before it commits and sends sign.
        try FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
    }
}
