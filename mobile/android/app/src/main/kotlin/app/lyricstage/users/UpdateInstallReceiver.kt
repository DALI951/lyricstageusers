package app.lyricstage.users

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File

/**
 * Launches Android's native APK installer directly when the user taps the
 * "Update Ready — Install Update" notification from outside the app.
 */
class UpdateInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val apkPath = intent?.getStringExtra(EXTRA_APK_PATH)?.trim().orEmpty()
        if (apkPath.isEmpty()) return
        launchInstallerFromContext(context, apkPath)
    }

    companion object {
        const val EXTRA_APK_PATH = "apk_path"

        fun launchInstallerFromContext(context: Context, apkPath: String): String {
            val file = File(apkPath)
            if (!file.exists() || file.length() < 100_000L) {
                return "missing"
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !context.packageManager.canRequestPackageInstalls()
            ) {
                val permIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${context.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(permIntent)
                return "needs_permission"
            }

            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                file
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(installIntent)
            return "launched"
        }
    }
}
