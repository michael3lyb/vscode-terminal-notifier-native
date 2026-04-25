import Foundation
import UserNotifications

// Categories are the only way to attach action buttons in UN. Each unique set of actions
// gets a stable category identifier derived from a hash of the spec, so we register each
// shape at most once per helper lifetime.
final class CategoryRegistry {
    private let lock = NSLock()
    private var registered: Set<String> = []

    func registerIfNeeded(actions: [[String: Any]], center: UNUserNotificationCenter) -> String {
        let categoryID = Self.categoryID(for: actions)

        lock.lock()
        let needsRegister = !registered.contains(categoryID)
        if needsRegister { registered.insert(categoryID) }
        lock.unlock()

        guard needsRegister else { return categoryID }

        let unActions: [UNNotificationAction] = actions.compactMap { spec in
            guard let id = spec["id"] as? String,
                  let title = spec["title"] as? String else { return nil }

            let options: UNNotificationActionOptions = {
                var opts: UNNotificationActionOptions = []
                if (spec["destructive"] as? Bool) == true { opts.insert(.destructive) }
                if (spec["authenticationRequired"] as? Bool) == true { opts.insert(.authenticationRequired) }
                if (spec["foreground"] as? Bool) == true { opts.insert(.foreground) }
                return opts
            }()

            if let textInput = spec["textInput"] as? [String: Any] {
                let placeholder = (textInput["placeholder"] as? String) ?? ""
                let buttonTitle = (textInput["buttonTitle"] as? String) ?? "Send"
                return UNTextInputNotificationAction(
                    identifier: id,
                    title: title,
                    options: options,
                    textInputButtonTitle: buttonTitle,
                    textInputPlaceholder: placeholder
                )
            }
            return UNNotificationAction(identifier: id, title: title, options: options)
        }

        center.getNotificationCategories { existing in
            var next = existing
            next.insert(UNNotificationCategory(
                identifier: categoryID,
                actions: unActions,
                intentIdentifiers: [],
                options: []
            ))
            center.setNotificationCategories(next)
        }

        return categoryID
    }

    private static func categoryID(for actions: [[String: Any]]) -> String {
        // Stable hash based on action ids + titles. Collision risk is negligible for
        // the tiny number of distinct categories we'll ever register.
        let key = actions.map { spec -> String in
            let id = (spec["id"] as? String) ?? ""
            let title = (spec["title"] as? String) ?? ""
            let hasInput = (spec["textInput"] != nil) ? "T" : "N"
            return "\(id)|\(title)|\(hasInput)"
        }.joined(separator: "#")
        return "cat-\(abs(key.hashValue))"
    }
}
