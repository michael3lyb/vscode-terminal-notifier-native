// Shared types between extension code and the Swift helper IPC protocol.
// The Swift helper emits/accepts newline-delimited JSON matching these shapes.

export interface NotificationAction {
    id: string;
    title: string;
    destructive?: boolean;
    authenticationRequired?: boolean;
    foreground?: boolean;
    textInput?: {
        placeholder: string;
        buttonTitle: string;
    };
}

export interface ShowNotificationRequest {
    type: 'show';
    id: string;
    title: string;
    subtitle?: string;
    body: string;
    sound?: 'default' | 'none' | string | null;
    attachment?: string;
    actions?: NotificationAction[];
    userInfo: {
        tid?: string;
        folder?: string;
        extId?: string;
        [key: string]: unknown;
    };
}

export type HelperInbound =
    | ShowNotificationRequest
    | { type: 'dismiss'; id: string }
    | { type: 'dismissAll' }
    | { type: 'ping' }
    | { type: 'quit' };

export type HelperOutbound =
    | { type: 'ready'; permission: 'granted' | 'denied' }
    | { type: 'delivered'; id: string }
    | { type: 'failed'; id: string; error: string }
    | { type: 'clicked'; id: string; userInfo: Record<string, unknown> }
    | { type: 'dismissed'; id: string; reason: string; userInfo: Record<string, unknown> }
    | { type: 'action'; id: string; actionId: string; userInfo: Record<string, unknown> }
    | { type: 'reply'; id: string; actionId: string; text: string; userInfo: Record<string, unknown> }
    | { type: 'shutdown'; reason: string }
    | { type: 'pong' }
    | { type: 'error'; error: string; stage?: string; raw?: string; value?: string };

export interface ExtensionSettings {
    preferOsNotifications: boolean;
    showVsCodeNotification: boolean;
    ignoreProgressOsc9_4: boolean;
    notificationSound: string | null;
    skipWhenActiveTerminal: boolean;
}
