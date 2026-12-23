package app.hamesh.reader

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.MessageDigest

@InvokeArg
class InstallApkArgs {
  lateinit var path: String
  lateinit var version: String
}

/**
 * Receives a verified APK downloaded by the Rust updater and opens the Android
 * package installer for the user's confirmation. The downloaded file is never
 * installed silently; the system installer and package signature enforcement
 * remain the final authority.
 */
@TauriPlugin
class UpdatePlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun installApk(invoke: Invoke) {
    val result = JSObject()
    try {
      val args = invoke.parseArgs(InstallApkArgs::class.java)
      val outcome = verifyAndInstall(args.path)
      result.put("ok", outcome.first)
      outcome.second?.let { result.put("code", it) }
    } catch (_: Exception) {
      result.put("ok", false)
      result.put("code", "install_failed")
    }
    invoke.resolve(result)
  }

  private fun fail(code: String): Pair<Boolean, String?> = Pair(false, code)

  private fun verifyAndInstall(rawPath: String): Pair<Boolean, String?> {
    val updatesDir = File(activity.cacheDir, "updates").canonicalFile
    val apk = File(rawPath).canonicalFile
    if (apk.parentFile != updatesDir || !apk.name.endsWith(".apk") || !apk.isFile || apk.length() == 0L) {
      return fail("invalid_apk")
    }

    val packageManager = activity.packageManager
    val archive = packageInfo(packageManager, apk.absolutePath) ?: return fail("invalid_apk")
    if (archive.packageName != activity.packageName) return fail("package_mismatch")

    val installed = packageInfo(packageManager, activity.packageName) ?: return fail("install_failed")
    if (PackageInfoCompat.getLongVersionCode(archive) <= PackageInfoCompat.getLongVersionCode(installed)) {
      return fail("not_newer")
    }
    val archiveDigests = signingDigests(archive)
    val installedDigests = signingDigests(installed)
    if (archiveDigests.isEmpty() || installedDigests.isEmpty() || archiveDigests != installedDigests) {
      return fail("signature_mismatch")
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
      try {
        val settingsIntent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${activity.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.startActivity(settingsIntent)
      } catch (_: Exception) {
        return fail("install_failed")
      }
      return fail("permission_required")
    }

    return try {
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
      val installIntent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.startActivity(installIntent)
      Pair(true, null)
    } catch (_: Exception) {
      fail("install_failed")
    }
  }

  private fun packageInfo(packageManager: PackageManager, target: String): PackageInfo? {
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES
    } else {
      @Suppress("DEPRECATION")
      PackageManager.GET_SIGNATURES
    }
    return try {
      if (target.startsWith("/")) {
        packageManager.getPackageArchiveInfo(target, flags)
      } else {
        packageManager.getPackageInfo(target, flags)
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun signingDigests(info: PackageInfo): Set<String> {
    val signatures: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      info.signingInfo?.apkContentsSigners
    } else {
      @Suppress("DEPRECATION")
      info.signatures
    }
    val digests = mutableSetOf<String>()
    signatures?.forEach { signature ->
      digests.add(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).joinToString("") {
        "%02x".format(it)
      })
    }
    return digests
  }
}
