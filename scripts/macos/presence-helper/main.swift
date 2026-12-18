import Darwin

exit(PresenceHelperCLI.run(arguments: Array(CommandLine.arguments.dropFirst())) { name in
    StudioPresenceSigner(evaluator: StudioLAPresenceEvaluator(), key: StudioSecureEnclaveSigningKey(name: name))
})
