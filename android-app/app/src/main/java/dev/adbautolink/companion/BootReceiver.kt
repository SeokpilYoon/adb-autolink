package dev.adbautolink.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            // Before the first unlock only if the user wants it; BOOT_COMPLETED follows the unlock in any case.
            Intent.ACTION_LOCKED_BOOT_COMPLETED -> if (Prefs(context).startAtBoot) WifiWatcherService.sync(context)
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> WifiWatcherService.sync(context)
        }
    }
}
