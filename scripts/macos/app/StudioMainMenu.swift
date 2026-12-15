import AppKit

/// Minimal standard main menu for the menu-bar/window app: Cmd+Q quits and stops only the bundled helper,
/// Cmd+W hides the single window, and Edit commands keep copy/paste working inside the WKWebView pages.
enum StudioMainMenu {
    static func build(hideTarget: AnyObject?, hideAction: Selector, quitTarget: AnyObject?, quitAction: Selector) -> NSMenu {
        let main = NSMenu()
        main.autoenablesItems = false

        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu(title: "Memory Studio")
        appItem.submenu = appMenu
        let quitItem = NSMenuItem(title: "Quit Memory Studio", action: quitAction, keyEquivalent: "q")
        quitItem.target = quitTarget
        quitItem.keyEquivalentModifierMask = [.command]
        appMenu.addItem(quitItem)

        let fileItem = NSMenuItem()
        main.addItem(fileItem)
        let fileMenu = NSMenu(title: "File")
        fileItem.submenu = fileMenu
        let closeItem = NSMenuItem(title: "Close Window", action: hideAction, keyEquivalent: "w")
        closeItem.target = hideTarget
        closeItem.keyEquivalentModifierMask = [.command]
        closeItem.isEnabled = true
        fileMenu.addItem(closeItem)

        let editItem = NSMenuItem()
        main.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editItem.submenu = editMenu
        let editEntries: [(String, Selector, String)] = [
            ("Undo", Selector(("undo:")), "z"),
            ("Cut", #selector(NSText.cut(_:)), "x"),
            ("Copy", #selector(NSText.copy(_:)), "c"),
            ("Paste", #selector(NSText.paste(_:)), "v"),
            ("Select All", #selector(NSText.selectAll(_:)), "a")
        ]
        for (title, action, key) in editEntries {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.target = nil
            item.isEnabled = true
            editMenu.addItem(item)
        }

        let windowItem = NSMenuItem()
        main.addItem(windowItem)
        let windowMenu = NSMenu(title: "Window")
        windowItem.submenu = windowMenu
        for (title, action, key) in [("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), ("Zoom", #selector(NSWindow.performZoom(_:)), "")] {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.target = nil
            item.isEnabled = true
            windowMenu.addItem(item)
        }

        return main
    }

    @discardableResult
    static func install(hideTarget: AnyObject?, hideAction: Selector, quitTarget: AnyObject?, quitAction: Selector) -> NSMenu {
        let menu = build(hideTarget: hideTarget, hideAction: hideAction, quitTarget: quitTarget, quitAction: quitAction)
        NSApp.mainMenu = menu
        NSApp.windowsMenu = menu.items.last?.submenu
        return menu
    }
}
