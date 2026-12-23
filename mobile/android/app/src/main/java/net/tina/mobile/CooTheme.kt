package net.tina.mobile

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.view.View
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import java.io.File
import java.io.FileOutputStream

/** Shared color roles for Compose and the existing feature panels. */
data class CooPalette(
    @JvmField val background: Int,
    @JvmField val panel: Int,
    @JvmField val ink: Int,
    @JvmField val muted: Int,
    @JvmField val accent: Int,
    @JvmField val onAccent: Int,
    @JvmField val selected: Int,
    @JvmField val drawer: Int,
    @JvmField val divider: Int,
    @JvmField val userMessage: Int,
    @JvmField val media: Int,
    @JvmField val dark: Boolean,
)

data class CooV2Colors(
    val bg: Color, val surface: Color, val inset: Color, val soft: Color, val line: Color, val lineStrong: Color,
    val text: Color, val textSoft: Color, val muted: Color,
    val brand: Color, val onBrand: Color, val brandSoft: Color, val brandInk: Color,
    val accent: Color, val accentInk: Color,
    val ok: Color, val okSoft: Color, val warn: Color, val warnSoft: Color,
    val danger: Color, val dangerSoft: Color,
)
internal data class Tone(
    val primary: Long, val onPrimary: Long, val primaryContainer: Long, val onPrimaryContainer: Long,
    val secondary: Long, val secondaryContainer: Long, val onSecondaryContainer: Long, val tertiary: Long,
    val background: Long, val onBackground: Long, val onSurfaceVariant: Long, val outlineVariant: Long,
)

/** A named palette. `secondaryContainer` doubles as the user's own chat bubble. */
class CooThemeSpec internal constructor(
    val key: String, val title: String, val subtitle: String,
    internal val light: Tone, internal val dark: Tone,
)

/** Preset chat wallpapers; the scrim over them always uses the active theme background. */
class CooBackdrop internal constructor(val key: String, val title: String, val light: List<Long>, val dark: List<Long>)

data class CooChatStyle(
    val bubble: String,
    val bubbleAlpha: Float,
    val backdrop: String,
    val scrim: Float,
    val image: Bitmap?,
    val userAvatar: Bitmap? = null,
    val botAvatar: Bitmap? = null,
)

object CooAppearance {
    private const val PREFS = "coo-appearance-v1"
    private const val MODE = "mode"
    private const val DYNAMIC = "dynamic"
    private const val THEME = "theme"
    private const val COMPACT = "compact"
    private const val BUBBLE = "bubble"
    private const val BUBBLE_ALPHA = "bubble_alpha"
    private const val BACKDROP = "backdrop"
    private const val SCRIM = "scrim"
    const val SYSTEM = "system"
    const val LIGHT = "light"
    const val DARK = "dark"
    const val BUBBLE_CLASSIC = "classic"
    const val BUBBLE_TAIL = "tail"
    const val BUBBLE_GLASS = "glass"
    const val BACKDROP_NONE = "none"
    const val BACKDROP_IMAGE = "image"
    val logoYellow = Color(0xFF081624)

    val themes: List<CooThemeSpec> = listOf(
        CooThemeSpec("ffa_v2", "森雾青绿", "宣纸雾绿与深森青双档高定",
            Tone(0xFF3C6751, 0xFFFFFFFF, 0xFFE7EFE8, 0xFF2D5140, 0xFF2B6B46, 0xFFD6F5A6, 0xFF2F4A1F, 0xFF8A5A1A,
                0xFFF5F7F3, 0xFF1E2621, 0xFF6B766C, 0xFFE3E8DD),
            Tone(0xFF8FC7A8, 0xFF06120B, 0xFF1E2F26, 0xFFA9DABC, 0xFF8FD8AE, 0xFF222B25, 0xFFE9EEE9, 0xFFF2C281,
                0xFF0F1412, 0xFFE9EEE9, 0xFF95A29A, 0xFF27312A)),
        CooThemeSpec("mint", "薄荷奶绿", "Mint Cream · 清透治愈的青绿与奶白",
            Tone(0xFF236A52, 0xFFFFFFFF, 0xFFB6EFD3, 0xFF00513B, 0xFF705B0F, 0xFFF8E7A5, 0xFF544400, 0xFF34657A,
                0xFFF8FAF3, 0xFF171E19, 0xFF3E4A42, 0xFFBECBBF),
            Tone(0xFF8AD9B9, 0xFF003828, 0xFF195440, 0xFFAFF2D4, 0xFFF3D875, 0xFF514413, 0xFFFFE79C, 0xFFA9CFE2,
                0xFF101713, 0xFFE0E8E0, 0xFFC0CCC2, 0xFF3E4A42)),
        CooThemeSpec("crystal", "清透微蓝", "QQ Crystal Blue · 清爽亮蓝与冰川灰白",
            Tone(0xFF0B74D6, 0xFFFFFFFF, 0xFFD6EAFF, 0xFF003A6E, 0xFF3D6A8F, 0xFF1E9BFF, 0xFFFFFFFF, 0xFF6B5FD3,
                0xFFF2F6FA, 0xFF141B24, 0xFF46505C, 0xFFC3CCD8),
            Tone(0xFF7CC4FF, 0xFF00325A, 0xFF0D4A80, 0xFFD4EAFF, 0xFFA9C8E6, 0xFF1A6FC2, 0xFFF0F7FF, 0xFFC2B8FF,
                0xFF0E141B, 0xFFE1E8F0, 0xFFB9C4D0, 0xFF37424F)),
        CooThemeSpec("sakura", "樱花柔粉", "Sakura Blush · 温润樱粉与暖调霞光",
            Tone(0xFFB0476A, 0xFFFFFFFF, 0xFFFFD9E3, 0xFF5C1131, 0xFF8A5A3C, 0xFFFFDDE4, 0xFF5C1131, 0xFF7A5AA8,
                0xFFFFF7F8, 0xFF24191C, 0xFF5A4549, 0xFFE5CCD2),
            Tone(0xFFFFB0C8, 0xFF5E1133, 0xFF7D2A4A, 0xFFFFD9E3, 0xFFF2BFA4, 0xFF6A2C45, 0xFFFFE1EA, 0xFFD8BCFF,
                0xFF1C1316, 0xFFF0DEE2, 0xFFD6C1C6, 0xFF4D3B40)),
        CooThemeSpec("aurora", "极光暗夜紫", "Aurora Violet · 深邃星夜与霓虹紫青",
            Tone(0xFF6D3FD8, 0xFFFFFFFF, 0xFFE7DEFF, 0xFF2A0A6E, 0xFF00838F, 0xFF6E45F0, 0xFFFFFFFF, 0xFF00A3A3,
                0xFFF7F5FF, 0xFF1A1630, 0xFF4B4568, 0xFFCEC8E6),
            Tone(0xFFC4B0FF, 0xFF30108A, 0xFF4A2DB0, 0xFFE7DEFF, 0xFF5CF2E2, 0xFF6A3DF0, 0xFFFFFFFF, 0xFF5CF2E2,
                0xFF0B0A1A, 0xFFE6E2FF, 0xFFBEB8DA, 0xFF34305A)),
        CooThemeSpec("amber", "暖阳琥珀", "Warm Amber · 羊皮纸与暖金质感",
            Tone(0xFF9A5B00, 0xFFFFFFFF, 0xFFFFDDB3, 0xFF3B2000, 0xFF7A5A2E, 0xFFF6E2BE, 0xFF3E2A0A, 0xFF5F6B2E,
                0xFFFBF4E6, 0xFF2A2116, 0xFF5B4E3C, 0xFFDCCBAE),
            Tone(0xFFFFB95C, 0xFF4A2800, 0xFF6E4000, 0xFFFFDDB3, 0xFFE2C38F, 0xFF5A4320, 0xFFF8E3BF, 0xFFC7D38F,
                0xFF1A150E, 0xFFEFE3D1, 0xFFD3C3AA, 0xFF4C4130)),
        CooThemeSpec("ink", "极简水墨", "Minimal Ink · 黑白灰杂志风",
            Tone(0xFF1C1C1E, 0xFFFFFFFF, 0xFFE4E4E7, 0xFF1C1C1E, 0xFF5A5A5F, 0xFF26262A, 0xFFF5F5F5, 0xFF8A8A8F,
                0xFFFAFAF8, 0xFF111112, 0xFF55555A, 0xFFD4D4D6),
            Tone(0xFFEDEDED, 0xFF151515, 0xFF3A3A3C, 0xFFF2F2F2, 0xFFB5B5B8, 0xFFE6E6E6, 0xFF141414, 0xFF9A9AA0,
                0xFF0E0E0F, 0xFFECECEC, 0xFFB0B0B4, 0xFF3A3A3C)),
    )

    val backdrops: List<CooBackdrop> = listOf(
        CooBackdrop(BACKDROP_NONE, "纯净", emptyList(), emptyList()),
        CooBackdrop("dawn", "晨雾", listOf(0xFFFDF6E3, 0xFFE3F2EC, 0xFFDDE8F7), listOf(0xFF1A2420, 0xFF16202A, 0xFF201A2A)),
        CooBackdrop("ocean", "海盐", listOf(0xFFE0F2FF, 0xFFF4FAFF, 0xFFD7F5EE), listOf(0xFF0B1E33, 0xFF0E1622, 0xFF0B2A2A)),
        CooBackdrop("blush", "樱霞", listOf(0xFFFFE4EC, 0xFFFFF4E8, 0xFFF3E6FF), listOf(0xFF2A1520, 0xFF24161A, 0xFF1F1530)),
        CooBackdrop("night", "星夜", listOf(0xFFE9E4FF, 0xFFDDF6F8, 0xFFF4F1FF), listOf(0xFF140E33, 0xFF0A1A2E, 0xFF1E0B30)),
        CooBackdrop("paper", "麦田", listOf(0xFFFAF0D7, 0xFFF5E6C8, 0xFFFDF8EC), listOf(0xFF221A0E, 0xFF1C1610, 0xFF2A2012)),
    )

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @JvmStatic fun mode(context: Context): String = prefs(context)
        .getString(MODE, SYSTEM)?.takeIf { it in listOf(SYSTEM, LIGHT, DARK) } ?: SYSTEM
    @JvmStatic fun isCompact(context: Context): Boolean = prefs(context).getBoolean(COMPACT, false)
    @JvmStatic fun setCompact(context: Context, compact: Boolean) {
        prefs(context).edit().putBoolean(COMPACT, compact).apply()
    }
    @JvmStatic fun dynamic(context: Context): Boolean = prefs(context).getBoolean(DYNAMIC, false)
    @JvmStatic fun setMode(context: Context, mode: String) {
        require(mode in listOf(SYSTEM, LIGHT, DARK))
        prefs(context).edit().putString(MODE, mode).apply()
    }
    @JvmStatic fun setDynamic(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(DYNAMIC, enabled).apply()
    }
    @JvmStatic fun theme(context: Context): CooThemeSpec {
        val key = prefs(context).getString(THEME, null)
        return themes.firstOrNull { it.key == key } ?: themes[0]
    }
    @JvmStatic fun setTheme(context: Context, key: String) {
        require(themes.any { it.key == key })
        prefs(context).edit().putString(THEME, key).apply()
    }
    @JvmStatic fun isDark(context: Context): Boolean = when (mode(context)) {
        DARK -> true
        LIGHT -> false
        else -> context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    }

    fun scheme(context: Context): ColorScheme {
        val dark = isDark(context)
        if (dynamic(context) && Build.VERSION.SDK_INT >= 31) {
            try { return if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context) }
            catch (_: RuntimeException) { /* Some vendor systems do not provide a complete palette. */ }
        }
        return scheme(theme(context), dark)
    }

    fun scheme(spec: CooThemeSpec, dark: Boolean): ColorScheme {
        val t = if (dark) spec.dark else spec.light
        if (spec.key == "ffa_v2") return ffaScheme(t, dark)
        val bg = Color(t.background); val ink = Color(t.onBackground); val primary = Color(t.primary)
        // Surfaces lean slightly toward the ink and the primary so every theme keeps its own temperature.
        fun step(ink: Float, tint: Float) = lerp(lerp(bg, Color(t.onBackground), ink), primary, tint)
        return if (dark) darkColorScheme(
            primary = primary, onPrimary = Color(t.onPrimary),
            primaryContainer = Color(t.primaryContainer), onPrimaryContainer = Color(t.onPrimaryContainer),
            secondary = Color(t.secondary), onSecondary = bg,
            secondaryContainer = Color(t.secondaryContainer), onSecondaryContainer = Color(t.onSecondaryContainer),
            tertiary = Color(t.tertiary), onTertiary = bg,
            background = bg, onBackground = ink, surface = bg, onSurface = ink,
            surfaceVariant = Color(t.outlineVariant), onSurfaceVariant = Color(t.onSurfaceVariant),
            surfaceContainerLowest = lerp(bg, Color.Black, .35f), surfaceContainerLow = step(.04f, .02f),
            surfaceContainer = step(.07f, .03f), surfaceContainerHigh = step(.11f, .04f),
            surfaceContainerHighest = step(.15f, .05f), outlineVariant = Color(t.outlineVariant),
            outline = lerp(Color(t.outlineVariant), ink, .3f),
        ) else lightColorScheme(
            primary = primary, onPrimary = Color(t.onPrimary),
            primaryContainer = Color(t.primaryContainer), onPrimaryContainer = Color(t.onPrimaryContainer),
            secondary = Color(t.secondary), onSecondary = Color.White,
            secondaryContainer = Color(t.secondaryContainer), onSecondaryContainer = Color(t.onSecondaryContainer),
            tertiary = Color(t.tertiary), onTertiary = Color.White,
            background = bg, onBackground = ink, surface = bg, onSurface = ink,
            surfaceVariant = lerp(Color(t.outlineVariant), bg, .45f), onSurfaceVariant = Color(t.onSurfaceVariant),
            surfaceContainerLowest = lerp(bg, Color.White, .7f), surfaceContainerLow = step(.02f, .025f),
            surfaceContainer = step(.035f, .045f), surfaceContainerHigh = step(.06f, .05f),
            surfaceContainerHighest = step(.085f, .06f), outlineVariant = Color(t.outlineVariant),
            outline = lerp(Color(t.outlineVariant), ink, .35f),
        )
    }

    private fun ffaScheme(t: Tone, dark: Boolean): ColorScheme {
        val base = if (dark) darkColorScheme() else lightColorScheme()
        val ink = Color(t.onBackground)
        val surface = Color(if (dark) 0xFF171E19 else 0xFFFFFFFF)
        return base.copy(
            primary = Color(t.primary), onPrimary = Color(t.onPrimary),
            primaryContainer = Color(t.primaryContainer), onPrimaryContainer = Color(t.onPrimaryContainer),
            secondary = Color(t.secondary), onSecondary = Color(t.onPrimary),
            secondaryContainer = Color(t.secondaryContainer), onSecondaryContainer = Color(t.onSecondaryContainer),
            tertiary = Color(t.tertiary), onTertiary = Color(t.onPrimary),
            tertiaryContainer = Color(if (dark) 0xFF332A1A else 0xFFFBF2E3), onTertiaryContainer = Color(t.tertiary),
            background = Color(t.background), onBackground = ink, surface = surface, onSurface = ink,
            surfaceVariant = Color(if (dark) 0xFF222B25 else 0xFFEEF1E9), surfaceTint = Color(t.primary),
            onSurfaceVariant = Color(t.onSurfaceVariant), outlineVariant = Color(t.outlineVariant),
            surfaceContainerLowest = Color(if (dark) 0xFF131A16 else 0xFFFFFFFF),
            surfaceContainerLow = Color(if (dark) 0xFF171E19 else 0xFFF4F6F1),
            surfaceContainer = Color(if (dark) 0xFF222B25 else 0xFFEEF1E9),
            surfaceContainerHigh = Color(if (dark) 0xFF2B352D else 0xFFE4EADE),
            surfaceContainerHighest = Color(if (dark) 0xFF37443B else 0xFFE4EADE),
            outline = Color(if (dark) 0xFF37443B else 0xFFD2D9C9),
            error = Color(if (dark) 0xFFFFA3A3 else 0xFFA53535), onError = Color(t.onPrimary),
            errorContainer = Color(if (dark) 0xFF331E1E else 0xFFFBEEEE),
            onErrorContainer = Color(if (dark) 0xFFFFBCBC else 0xFF8D2B2B),
        )
    }

    @JvmStatic fun palette(context: Context): CooPalette {
        val s = scheme(context)
        return CooPalette(s.background.toArgb(), s.surfaceContainer.toArgb(), s.onSurface.toArgb(),
            s.onSurfaceVariant.toArgb(), s.primary.toArgb(), s.onPrimary.toArgb(), s.primaryContainer.toArgb(),
            s.surfaceContainerLow.toArgb(), s.outlineVariant.toArgb(), s.secondaryContainer.toArgb(),
            s.surfaceContainerHighest.toArgb(), isDark(context))
    }

    // ---- Chat bubbles and wallpaper ----

    @JvmStatic fun bubble(context: Context): String = prefs(context).getString(BUBBLE, BUBBLE_TAIL)
        ?.takeIf { it in listOf(BUBBLE_CLASSIC, BUBBLE_TAIL, BUBBLE_GLASS) } ?: BUBBLE_TAIL
    @JvmStatic fun setBubble(context: Context, value: String) {
        require(value in listOf(BUBBLE_CLASSIC, BUBBLE_TAIL, BUBBLE_GLASS))
        prefs(context).edit().putString(BUBBLE, value).apply()
    }
    @JvmStatic fun bubbleAlpha(context: Context): Float = prefs(context).getFloat(BUBBLE_ALPHA, 1f).coerceIn(.35f, 1f)
    @JvmStatic fun setBubbleAlpha(context: Context, value: Float) {
        prefs(context).edit().putFloat(BUBBLE_ALPHA, value.coerceIn(.35f, 1f)).apply()
    }
    @JvmStatic fun backdrop(context: Context): String {
        val value = prefs(context).getString(BACKDROP, BACKDROP_NONE) ?: BACKDROP_NONE
        if (value == BACKDROP_IMAGE) return if (backgroundFile(context).isFile) value else BACKDROP_NONE
        return value.takeIf { key -> backdrops.any { it.key == key } } ?: BACKDROP_NONE
    }
    @JvmStatic fun setBackdrop(context: Context, value: String) {
        require(value == BACKDROP_IMAGE || backdrops.any { it.key == value })
        prefs(context).edit().putString(BACKDROP, value).apply()
    }
    /** Share of the theme background laid over the wallpaper; keeps text readable on busy photos. */
    @JvmStatic fun scrim(context: Context): Float = prefs(context).getFloat(SCRIM, .35f).coerceIn(0f, .9f)
    @JvmStatic fun setScrim(context: Context, value: Float) {
        prefs(context).edit().putFloat(SCRIM, value.coerceIn(0f, .9f)).apply()
    }

    @JvmStatic fun chatStyle(context: Context): CooChatStyle {
        val backdrop = backdrop(context)
        return CooChatStyle(bubble(context), bubbleAlpha(context), backdrop, scrim(context),
            if (backdrop == BACKDROP_IMAGE) backgroundImage(context) else null,
            userAvatarImage(context), botAvatarImage(context))
    }

    private fun backgroundFile(context: Context) = File(File(context.filesDir, "coo-appearance"), "chat-background.jpg")
    private fun userAvatarFile(context: Context) = File(File(context.filesDir, "coo-appearance"), "user-avatar.jpg")
    private fun botAvatarFile(context: Context) = File(File(context.filesDir, "coo-appearance"), "bot-avatar.jpg")
    private var cachedImage: Pair<Long, Bitmap>? = null
    private var cachedUserAvatar: Pair<Long, Bitmap>? = null
    private var cachedBotAvatar: Pair<Long, Bitmap>? = null

    @JvmStatic @Synchronized fun userAvatarImage(context: Context): Bitmap? {
        val file = userAvatarFile(context)
        if (!file.isFile) return null
        cachedUserAvatar?.let { (stamp, image) -> if (stamp == file.lastModified()) return image }
        val image = try { BitmapFactory.decodeFile(file.absolutePath) } catch (_: OutOfMemoryError) { null } ?: return null
        cachedUserAvatar = file.lastModified() to image
        return image
    }

    @JvmStatic @Synchronized fun botAvatarImage(context: Context): Bitmap? {
        val file = botAvatarFile(context)
        if (!file.isFile) return null
        cachedBotAvatar?.let { (stamp, image) -> if (stamp == file.lastModified()) return image }
        val image = try { BitmapFactory.decodeFile(file.absolutePath) } catch (_: OutOfMemoryError) { null } ?: return null
        cachedBotAvatar = file.lastModified() to image
        return image
    }

    @JvmStatic fun importUserAvatar(context: Context, uri: Uri) = importAvatarFile(context, uri, userAvatarFile(context), true)
    @JvmStatic fun importBotAvatar(context: Context, uri: Uri) = importAvatarFile(context, uri, botAvatarFile(context), false)

    @JvmStatic @Synchronized fun resetUserAvatar(context: Context) {
        userAvatarFile(context).delete()
        cachedUserAvatar = null
    }

    @JvmStatic @Synchronized fun resetBotAvatar(context: Context) {
        botAvatarFile(context).delete()
        cachedBotAvatar = null
    }

    private fun importAvatarFile(context: Context, uri: Uri, file: File, isUser: Boolean) {
        val resolver = context.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, bounds) }
        require(bounds.outWidth > 0 && bounds.outHeight > 0) { "AVATAR_UNDECODABLE" }
        val options = BitmapFactory.Options()
        while (bounds.outWidth / options.inSampleSize > 512 || bounds.outHeight / options.inSampleSize > 512) options.inSampleSize *= 2
        val raw = resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, options) }
            ?: throw IllegalArgumentException("AVATAR_UNDECODABLE")
        val side = minOf(raw.width, raw.height)
        val cropped = Bitmap.createBitmap(raw, (raw.width - side) / 2, (raw.height - side) / 2, side, side)
        if (cropped !== raw) raw.recycle()
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        FileOutputStream(tmp).use { out -> cropped.compress(Bitmap.CompressFormat.JPEG, 90, out); out.fd.sync() }
        cropped.recycle()
        if (!tmp.renameTo(file)) { tmp.delete(); throw IllegalStateException("AVATAR_SAVE_FAILED") }
        synchronized(this) {
            if (isUser) cachedUserAvatar = null else cachedBotAvatar = null
        }
    }

    @JvmStatic @Synchronized fun backgroundImage(context: Context): Bitmap? {
        val file = backgroundFile(context)
        if (!file.isFile) return null
        cachedImage?.let { (stamp, image) -> if (stamp == file.lastModified()) return image }
        val image = try { BitmapFactory.decodeFile(file.absolutePath) } catch (_: OutOfMemoryError) { null } ?: return null
        cachedImage = file.lastModified() to image
        return image
    }

    /** Copies a picked picture, scaled to at most 1600 px, into private storage. Call off the main thread. */
    @JvmStatic fun importBackground(context: Context, uri: Uri) {
        val resolver = context.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, bounds) }
        require(bounds.outWidth > 0 && bounds.outHeight > 0) { "BACKGROUND_UNDECODABLE" }
        val options = BitmapFactory.Options()
        while (bounds.outWidth / options.inSampleSize > 1600 || bounds.outHeight / options.inSampleSize > 1600) options.inSampleSize *= 2
        val image = resolver.openInputStream(uri).use { BitmapFactory.decodeStream(it, null, options) }
            ?: throw IllegalArgumentException("BACKGROUND_UNDECODABLE")
        val file = backgroundFile(context)
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "chat-background.tmp")
        FileOutputStream(tmp).use { out -> image.compress(Bitmap.CompressFormat.JPEG, 88, out); out.fd.sync() }
        image.recycle()
        if (!tmp.renameTo(file)) { tmp.delete(); throw IllegalStateException("BACKGROUND_SAVE_FAILED") }
        synchronized(this) { cachedImage = null }
        setBackdrop(context, BACKDROP_IMAGE)
    }

    @Suppress("DEPRECATION")
    @JvmStatic fun applyWindow(activity: Activity) {
        val palette = palette(activity)
        activity.window.statusBarColor = palette.background
        activity.window.navigationBarColor = palette.background
        var flags = activity.window.decorView.systemUiVisibility
        flags = if (palette.dark) flags and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv() else flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        flags = if (palette.dark) flags and View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv() else flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        activity.window.decorView.systemUiVisibility = flags
        activity.window.decorView.setBackgroundColor(palette.background)
    }
}

fun CooAppearance.v2Colors(context: Context): CooV2Colors {
    val s = scheme(context)
    val dark = isDark(context)
    val ffa = theme(context).key == "ffa_v2" && !(dynamic(context) && Build.VERSION.SDK_INT >= 31)
    return CooV2Colors(
        bg = s.background, surface = s.surface,
        inset = if (ffa && dark) s.surfaceContainerLowest else s.surfaceContainerLow,
        soft = s.surfaceContainer, line = s.outlineVariant, lineStrong = s.outline,
        text = s.onSurface,
        textSoft = if (ffa) Color(if (dark) 0xFFCDD7D0 else 0xFF3B463F) else lerp(s.onSurface, s.onSurfaceVariant, .5f),
        muted = s.onSurfaceVariant, brand = s.primary, onBrand = s.onPrimary,
        brandSoft = s.primaryContainer, brandInk = s.onPrimaryContainer,
        accent = if (ffa && dark) Color(0xFFC9EE93) else s.secondaryContainer,
        accentInk = if (ffa && dark) Color(0xFF1C2C10) else s.onSecondaryContainer,
        ok = Color(if (dark) 0xFF8FD8AE else 0xFF2B6B46),
        okSoft = Color(if (dark) 0xFF162C20 else 0xFFE8F4EC),
        warn = if (ffa) s.tertiary else Color(if (dark) 0xFFF2C281 else 0xFF8A5A1A),
        warnSoft = Color(if (dark) 0xFF332A1A else 0xFFFBF2E3),
        danger = s.error, dangerSoft = s.errorContainer,
    )
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun CooExpressiveTheme(content: @Composable () -> Unit) {
    LocalConfiguration.current // Re-read the system theme after a configuration change.
    val context = LocalContext.current
    MaterialExpressiveTheme(colorScheme = CooAppearance.scheme(context), content = content)
}
