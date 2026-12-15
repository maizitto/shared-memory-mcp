import Foundation
import Darwin

/// Explicit test-only database override. The normal app mode never accepts `--db` or arbitrary paths:
/// it uses the CLI default (`defaultDatabasePath()` inside the private Node entrypoint).
enum TestDatabase {
    static let usageMessage = "Unsupported option. Memory Studio uses the CLI default database; --test-db accepts only fictional-*.db inside the temporary directory for tests."

    static func parse(arguments: [String]) throws -> String? {
        var selected: String?
        var index = 0
        while index < arguments.count {
            let argument = arguments[index]
            if argument == "--test-db" {
                guard selected == nil, index + 1 < arguments.count else {
                    throw ValidationError(usageMessage)
                }
                selected = try validate(arguments[index + 1])
                index += 2
            } else if argument.hasPrefix("--") {
                throw ValidationError(usageMessage)
            } else {
                // macOS may pass single-dash launch arguments such as -psn_0_... or -NS* defaults.
                index += 1
            }
        }
        return selected
    }

    static func validate(_ input: String) throws -> String {
        guard !input.isEmpty, !input.contains("\0"), input.hasPrefix("/") else {
            throw ValidationError("Invalid test database path.")
        }
        let url = URL(fileURLWithPath: input).standardizedFileURL
        let name = url.lastPathComponent
        guard name.range(of: "^fictional-[A-Za-z0-9._-]+\\.db$", options: .regularExpression) != nil else {
            throw ValidationError("Test database file must be named fictional-*.db.")
        }
        let parent = url.deletingLastPathComponent()
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: parent.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw ValidationError("Test database directory does not exist.")
        }
        let realParent = parent.resolvingSymlinksInPath().standardizedFileURL.path
        let temp = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL.path
        guard realParent == temp || realParent.hasPrefix(temp + "/") else {
            throw ValidationError("Test database must be inside the temporary directory.")
        }
        let candidate = URL(fileURLWithPath: realParent).appendingPathComponent(name).path
        var info = stat()
        if lstat(candidate, &info) == 0 {
            let type = info.st_mode & S_IFMT
            if type == S_IFLNK { throw ValidationError("Test database must not be a symbolic link.") }
            if type != S_IFREG { throw ValidationError("Test database must be a regular file.") }
        }
        return candidate
    }
}

struct ValidationError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}
