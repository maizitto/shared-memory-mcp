import SwiftUI
import AppKit

struct StudioRootView: View {
    @ObservedObject var controller: StudioController
    @Environment(\.colorScheme) private var colorScheme

    // Same tokens as Studio CSS, inverted for dark mode.
    private var paper: Color { colorScheme == .dark ? Color(red: 0.071, green: 0.071, blue: 0.071) : Color(red: 1.0, green: 1.0, blue: 1.0) }
    private var wash: Color { colorScheme == .dark ? Color(red: 0.110, green: 0.110, blue: 0.106) : Color(red: 0.965, green: 0.965, blue: 0.961) }
    private var ink: Color { colorScheme == .dark ? Color(red: 0.957, green: 0.957, blue: 0.945) : Color(red: 0.039, green: 0.039, blue: 0.039) }
    private var muted: Color { colorScheme == .dark ? Color(red: 0.702, green: 0.702, blue: 0.682) : Color(red: 0.333, green: 0.333, blue: 0.333) }
    private var line: Color { colorScheme == .dark ? Color(red: 0.204, green: 0.204, blue: 0.196) : Color(red: 0.894, green: 0.894, blue: 0.894) }
    private let accent = Color(red: 1.0, green: 0.451, blue: 0.0)

    var body: some View {
        ZStack {
            paper.ignoresSafeArea()
            switch controller.state {
            case .ready:
                StudioWebView(controller: controller)
                    .background(paper)
            case .starting:
                statusPanel(
                    title: "Starting Memory Studio",
                    message: "Opening the local database and starting the loopback server on 127.0.0.1. Nothing is sent to a cloud service.",
                    showProgress: true,
                    primaryLabel: nil
                )
            case .idle:
                statusPanel(
                    title: "Session ended after inactivity",
                    message: "The local Studio page stopped after 15 minutes without use. Your memory file is unchanged. Open Memory Studio from the menu bar or Dock to start a fresh local session.",
                    showProgress: false,
                    primaryLabel: "Reopen"
                )
            case .failed(let message):
                statusPanel(
                    title: "Memory Studio could not run",
                    message: message,
                    showProgress: false,
                    primaryLabel: controller.testConfigurationError == nil ? "Retry" : nil
                )
            }
        }
        .frame(minWidth: 760, minHeight: 560)
    }

    @ViewBuilder
    private func statusPanel(title: String, message: String, showProgress: Bool, primaryLabel: String?) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 14) {
                if let icon = NSApp.applicationIconImage {
                    Image(nsImage: icon)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: 56, height: 56)
                } else {
                    RoundedRectangle(cornerRadius: 12)
                        .fill(accent)
                        .frame(width: 56, height: 56)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("MEMORY STUDIO · LOCAL ONLY")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundColor(accent)
                    Text(title)
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundColor(ink)
                }
            }
            Rectangle().fill(line).frame(height: 1)
            Text(message)
                .font(.system(size: 14))
                .foregroundColor(muted)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if showProgress {
                ProgressView().progressViewStyle(.linear).tint(accent)
            }
            HStack(spacing: 12) {
                if let primaryLabel {
                    Button(primaryLabel) {
                        if controller.state == .idle {
                            controller.openStudio(route: nil)
                        } else {
                            controller.retry()
                        }
                    }
                    .keyboardShortcut(.defaultAction)
                }
                Spacer()
                Button("Quit") { NSApp.terminate(nil) }
            }
        }
        .padding(32)
        .frame(maxWidth: 620, alignment: .leading)
        .background(wash)
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(line, lineWidth: 1))
        .padding(40)
    }
}
