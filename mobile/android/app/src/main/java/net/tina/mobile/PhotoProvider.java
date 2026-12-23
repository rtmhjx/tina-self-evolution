package net.tina.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.File;
import java.io.FileNotFoundException;

/** A temporary, grant-only destination for the system camera. */
public final class PhotoProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/jpeg"; }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("coo-photo-[0-9]+\\.jpg")) throw new FileNotFoundException();
        File file = new File(getContext().getCacheDir(), name);
        if (!file.isFile()) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode));
    }
    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) {
        String name = u.getLastPathSegment();
        if (name == null || !name.matches("coo-photo-[0-9]+\\.jpg")) return null;
        File file = new File(getContext().getCacheDir(), name); if (!file.isFile()) return null;
        String[] columns = p == null ? new String[]{android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE} : p;
        MatrixCursor result = new MatrixCursor(columns); Object[] values = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (android.provider.OpenableColumns.DISPLAY_NAME.equals(columns[i])) values[i] = name;
            else if (android.provider.OpenableColumns.SIZE.equals(columns[i])) values[i] = file.length();
        }
        result.addRow(values); return result;
    }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
