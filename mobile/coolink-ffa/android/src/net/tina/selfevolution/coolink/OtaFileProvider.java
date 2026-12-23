package net.tina.selfevolution.coolink;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;

/**
 * Zero-dependency read-only ContentProvider exposing validated OTA APKs from `cacheDir/ota/`
 * to the Android package installer without requiring AndroidX FileProvider.
 */
public final class OtaFileProvider extends ContentProvider {
  static final String AUTHORITY_SUFFIX = ".ota";
  static final String PATH_SEGMENT = "update";
  private static final String APK_MIME = "application/vnd.android.package-archive";
  private static final String[] COLUMNS = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };

  static File otaDir(Context context) {
    return new File(context.getCacheDir(), "ota");
  }

  static Uri uriForFile(Context context, File file) {
    return new Uri.Builder()
      .scheme("content")
      .authority(context.getPackageName() + AUTHORITY_SUFFIX)
      .appendPath(PATH_SEGMENT)
      .appendPath(file.getName())
      .build();
  }

  private File resolveSafeApk(Uri uri) throws FileNotFoundException {
    Context context = getContext();
    if (context == null || uri == null) throw new FileNotFoundException("Unavailable");
    if (!"content".equals(uri.getScheme())) throw new FileNotFoundException("Invalid scheme");
    if (!(context.getPackageName() + AUTHORITY_SUFFIX).equals(uri.getAuthority())) {
      throw new FileNotFoundException("Invalid authority");
    }
    if (uri.getPathSegments().size() != 2 || !PATH_SEGMENT.equals(uri.getPathSegments().get(0))) {
      throw new FileNotFoundException("Invalid path");
    }
    String name = uri.getPathSegments().get(1);
    if (name == null || name.isEmpty() || !name.matches("[A-Za-z0-9._-]+\\.apk") || name.contains("..")) {
      throw new FileNotFoundException("Invalid APK filename");
    }
    try {
      File base = otaDir(context).getCanonicalFile();
      File target = new File(base, name).getCanonicalFile();
      if (!target.getPath().startsWith(base.getPath() + File.separator) || !target.isFile()) {
        throw new FileNotFoundException("APK not found");
      }
      return target;
    } catch (IOException e) {
      throw new FileNotFoundException("Cannot resolve APK");
    }
  }

  @Override public boolean onCreate() { return true; }
  @Override public String getType(Uri uri) { return APK_MIME; }
  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
    try {
      File file = resolveSafeApk(uri);
      MatrixCursor cursor = new MatrixCursor(COLUMNS, 1);
      cursor.addRow(new Object[]{ file.getName(), file.length() });
      return cursor;
    } catch (FileNotFoundException e) {
      return null;
    }
  }
  @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
    if (mode != null && !mode.equals("r")) throw new SecurityException("Read-only provider");
    return ParcelFileDescriptor.open(resolveSafeApk(uri), ParcelFileDescriptor.MODE_READ_ONLY);
  }
  @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
  @Override public int delete(Uri uri, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }
  @Override public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { throw new UnsupportedOperationException(); }
}
