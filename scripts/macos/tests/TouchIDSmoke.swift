// Manual sensor check only. No Keychain operations, ledger or signing helper.
import Foundation
import LocalAuthentication
import Darwin

func stop(_ reason: String) -> Never {
    print("STOP: \(reason)")
    exit(1)
}

func check(cancel: Bool) {
    let context = LAContext()
    defer { context.invalidate() }
    context.localizedFallbackTitle = ""
    context.touchIDAuthenticationAllowableReuseDuration = 0
    var error: NSError?
    let policy = LAPolicy.deviceOwnerAuthenticationWithBiometrics
    guard context.canEvaluatePolicy(policy, error: &error), context.biometryType == .touchID else {
        stop("Touch ID non disponibile (codice \(error?.code ?? 0)).")
    }

    let step = cancel ? "1/2: premi Annulla, senza toccare il sensore" : "2/2: usa Touch ID una volta"
    print("\n\(step). Premi Invio per aprire il dialogo, oppure q per uscire.")
    guard readLine() == "" else { stop("Interrotto prima del dialogo.") }
    let done = DispatchSemaphore(value: 0)
    context.evaluatePolicy(policy, localizedReason: "Memory Studio — prova sensore \(step)") { success, error in
        let failure = error as NSError?
        let diagnostic = failure.map { "\($0.domain) \($0.code)" } ?? "nessun errore"
        if cancel {
            if success { stop("Autenticazione riuscita invece di Annulla.") }
            guard failure?.domain == LAError.errorDomain, failure?.code == LAError.Code.userCancel.rawValue else {
                stop("Annullamento esplicito non rilevato (\(diagnostic)).")
            }
            print("PASS 1/2: annullamento rilevato.")
        } else {
            guard success else { stop("Autenticazione non riuscita (\(diagnostic)).") }
            print("PASS 2/2: autenticazione biometrica riuscita.")
        }
        done.signal()
    }
    guard done.wait(timeout: .now() + 120) == .success else {
        context.invalidate()
        stop("Tempo scaduto.")
    }
}

guard isatty(STDIN_FILENO) == 1, CommandLine.arguments.count == 1 else {
    stop("Avvia da un terminale interattivo senza argomenti.")
}
print("Memory Studio — test del solo sensore Touch ID. Nessuna firma o scrittura nel Portachiavi.")
check(cancel: true)
check(cancel: false)
