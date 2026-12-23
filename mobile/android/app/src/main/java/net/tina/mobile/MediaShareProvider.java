package net.tina.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;

/** Read-only, grant-only copies of chat attachments so another app can open or share them by their original name. */
public final class MediaShareProvider extends ContentProvider {
    private static final String DIRECTORY = "coo-share";

    /** Copies a stored attachment into the share area and returns a content URI for it. */
    static Uri publish(Context context, MediaStore.Item item, String fileName) throws IOException {
        File root = new File(context.getCacheDir(), DIRECTORY);
        String name = LocalStore.safeFileName(fileName == null ? item.id : fileName);
        File folder = new File(root, item.sha);
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("SHARE_DIRECTORY_FAILED");
        File target = new File(folder, name);
        if (!target.isFile() || target.length() != item.file.length())
            Files.copy(item.file.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        return new Uri.Builder().scheme("content").authority(context.getPackageName() + ".media")
                .appendPath(item.sha).appendPath(name).build();
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        java.util.List<String> parts = uri.getPathSegments();
        if (parts.size() != 2 || !parts.get(0).matches("[0-9a-f]{64}")) throw new FileNotFoundException();
        try {
            File root = new File(getContext().getCacheDir(), DIRECTORY).getCanonicalFile();
            File file = new File(new File(root, parts.get(0)), parts.get(1)).getCanonicalFile();
            if (!file.getPath().startsWith(root.getPath() + File.separator) || !file.isFile()) throw new FileNotFoundException();
            return file;
        } catch (IOException error) { throw new FileNotFoundException(); }
    }
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) {
        String name = uri.getLastPathSegment(); int dot = name == null ? -1 : name.lastIndexOf('.');
        String type = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(java.util.Locale.ROOT));
        return type == null ? "application/octet-stream" : type;
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(resolve(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Cursor query(Uri uri, String[] projection, String s, String[] a, String o) {
        File file;
        try { file = resolve(uri); } catch (FileNotFoundException missing) { return null; }
        String[] columns = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        MatrixCursor result = new MatrixCursor(columns); Object[] values = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) values[i] = file.getName();
            else if (OpenableColumns.SIZE.equals(columns[i])) values[i] = file.length();
        }
        result.addRow(values); return result;
    }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
