package net.tina.mobile.starpost

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/** Only the Starpost message-image cache is exposed through grantable content URIs. */
class StarpostImageProvider : ContentProvider() {
    companion object {
        @JvmStatic fun uri(context: Context, file: File): Uri {
            val root = File(context.cacheDir, "message-images").canonicalFile
            require(file.canonicalFile.parentFile == root)
            return Uri.Builder().scheme("content").authority(context.packageName + ".starpost-images")
                .appendPath(file.name).build()
        }
    }

    private fun resolve(uri: Uri): File {
        val name = uri.pathSegments.singleOrNull() ?: throw FileNotFoundException()
        if (!Regex("[0-9a-f]{64}\\.(png|jpg|gif|webp)").matches(name)) throw FileNotFoundException()
        val root = File(requireNotNull(context).cacheDir, "message-images").canonicalFile
        val file = File(root, name).canonicalFile
        if (file.parentFile != root || !file.isFile) throw FileNotFoundException()
        return file
    }

    override fun onCreate() = true
    override fun getType(uri: Uri): String = when (resolve(uri).extension) {
        "jpg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        else -> "image/png"
    }
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(resolve(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val file = resolve(uri)
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns).apply {
            addRow(columns.map { when (it) { OpenableColumns.DISPLAY_NAME -> file.name; OpenableColumns.SIZE -> file.length(); else -> null } })
        }
    }
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
}
