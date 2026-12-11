# Notifications on the watch

The watch shows notifications that a phone app sends over Bluetooth LE. It keeps the last 8 in memory (they are lost when the watch turns off).

## On the watch

| Button | What it does |
|---|---|
| new notification | the watch vibrates twice and shows it for 6 s |
| double press | open / close the notification list (like swiping down on a phone) |
| press (in the list) | next notification |
| hold (in the list) | **clear all** |

An amber dot with a number on the watch face shows how many notifications you have not seen yet.

The watch has no touch screen, so the "swipe down" is the double press. A touch screen (Waveshare 1.28inch Touch LCD, CST816S) needs extra I²C pins on the board – planned for the next board version.

## Sending a notification (for app developers)

| | UUID |
|---|---|
| Service | `5b7e1001-5356-4261-6e64-537461636e75` |
| Notification (write / write without response) | `5b7e1004-5356-4261-6e64-537461636e75` |
| Commands (write, notify) | `5b7e1002-5356-4261-6e64-537461636e75` |

Write one UTF-8 string per notification, at most 243 bytes (request MTU 247 first):

```
<app name> TAB <title> TAB <text>
```

* app name: up to 19 characters, title: up to 43, text: up to 139 (longer parts are cut)
* `<title> TAB <text>` or just `<text>` also work
* Romanian letters (ă â î ș ț) are shown without diacritics, emoji as `?`

To clear all notifications from the phone, write `notif=clear` to the command characteristic; the watch answers `ok notif`.

The website page [`watch/app/`](https://stancupatrick1.github.io/spitalul-virtual/watch/app/) has a "Notificare de test" form that sends one, so you can try it without an app.

### Android example (Kotlin)

An Android app reads the phone's notifications with a `NotificationListenerService` (the user allows it once in *Settings → Notifications → Device & app notifications*) and forwards them:

```kotlin
class WatchNotificationListener : NotificationListenerService() {
    override fun onNotificationPosted(sbn: StatusBarNotification) {
        if (sbn.isOngoing) return                                   // skip music players, downloads, …
        val extras = sbn.notification.extras
        val app = packageManager.getApplicationLabel(
            packageManager.getApplicationInfo(sbn.packageName, 0)).toString()
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
        var bytes = listOf(app, title, text).joinToString("\t") { it.replace('\t', ' ') }.toByteArray()
        if (bytes.size > 243) bytes = bytes.copyOf(243)
        WatchLink.write(NOTIF_UUID, bytes)                          // your BluetoothGatt write
    }
}
```

On iPhone, accessories normally read notifications through Apple's ANCS service instead; the watch does not support ANCS yet.
