import Foundation
import AppKit
import UserNotifications

// Entry point: boot NSApplication, install our delegate, run the main loop.
// LSUIElement=1 in Info.plist keeps us out of the Dock / menu bar.
let app = NSApplication.shared
let delegate = HelperAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
