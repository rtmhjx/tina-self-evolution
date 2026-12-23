package net.tina.mobile.starpost

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.unit.dp
import java.io.IOException
import org.json.JSONException
import org.json.JSONObject

internal data class TitlePalette(val light:List<Int>,val dark:List<Int>)
internal data class TitleSelection(val palette:TitlePalette,val fill:String,val font:String,val weight:Int)
internal class TitlePresets(
    private val defaults:Map<String,String>, private val backgrounds:Map<String,TitlePalette>,
    private val fills:Set<String>, private val fonts:Set<String>, private val weights:Map<String,Int>
) {
    fun select(style:JSONObject?):TitleSelection {
        fun option(key:String,choices:Set<String>):String {
            val value=style?.opt(key)
            return if(value is String && value in choices)value else defaults.getValue(key)
        }
        return TitleSelection(backgrounds.getValue(option("background",backgrounds.keys)),
            option("fill",fills),option("font",fonts),weights.getValue(option("weight",weights.keys)))
    }

    companion object {
        fun parse(raw:String):TitlePresets {
            val root=JSONObject(raw)
            fun names(group:JSONObject)=group.keys().asSequence().toList()
            val backgroundsJson=root.getJSONObject("backgrounds")
            fun palette(entry:JSONObject,key:String):List<Int> {
                val values=entry.getJSONArray(key)
                if(values.length()!=4)throw JSONException("Invalid title palette length")
                return (0..3).map { index ->
                    val value=values.getString(index)
                    if(value.isEmpty())throw JSONException("Invalid title color")
                    try { android.graphics.Color.parseColor(value) }
                    catch(invalid:IllegalArgumentException) { throw JSONException("Invalid title color") }
                }
            }
            val backgrounds=names(backgroundsJson).associateWith { id ->
                val entry=backgroundsJson.getJSONObject(id)
                TitlePalette(palette(entry,"light"),palette(entry,"dark"))
            }
            val fills=names(root.getJSONObject("fills")).filter{it in setOf("gradient","solid","outline")}.toSet()
            val fonts=names(root.getJSONObject("fonts")).filter{it in setOf("sans","serif","mono")}.toSet()
            val weightsJson=root.getJSONObject("weights")
            val weights=names(weightsJson).associateWith { id ->
                weightsJson.getJSONObject(id).getInt("value").also {
                    if(it !in 1..1000)throw JSONException("Invalid title font weight")
                }
            }
            val choices=mapOf("background" to backgrounds.keys,"fill" to fills,"font" to fonts,"weight" to weights.keys)
            val defaultsJson=root.getJSONObject("defaults")
            val defaults=choices.mapValues { (key,options) ->
                defaultsJson.getString(key).also { if(it !in options)throw JSONException("Invalid title default") }
            }
            return TitlePresets(defaults,backgrounds,fills,fonts,weights)
        }
    }
}

/** A decorative asset may fall back once; programming errors still propagate. */
internal class TitlePresetCache(private val readAsset:()->String) {
    private var loaded=false
    private var cached:TitlePresets?=null
    @Synchronized fun load():TitlePresets? {
        if(!loaded) {
            cached=try { TitlePresets.parse(readAsset()) }
                catch(unavailable:IOException) {
                    android.util.Log.w("StarpostTitle","Bundled title styles unavailable; using theme defaults")
                    null
                }
                catch(invalid:JSONException) {
                    android.util.Log.w("StarpostTitle","Bundled title styles invalid; using theme defaults")
                    null
                }
            loaded=true
        }
        return cached
    }
}

private object TitleDesign {
    private var cache:TitlePresetCache?=null
    @Synchronized fun load(context:android.content.Context):TitlePresets? {
        val application=context.applicationContext
        return (cache ?: TitlePresetCache {
            application.assets.open("title-style-presets.json").bufferedReader().use{it.readText()}
        }.also{cache=it}).load()
    }
}

/** Only server grants populate this badge; it is separate from nickname/role. */
@Composable internal fun AccountTitleBadge(title:String, compact:Boolean=false, style:JSONObject?=null) {
    if(title.isBlank())return
    val context=LocalContext.current
    val presets=remember(context){TitleDesign.load(context)}
    val selection=presets?.select(style)
    val fill=selection?.fill ?: "outline"
    val font=selection?.font ?: "sans"
    val dark=MaterialTheme.colorScheme.surface.luminance()<0.5f
    val colors=selection?.palette?.let { if(dark)it.dark else it.light }?.map{Color(it)} ?: listOf(
        MaterialTheme.colorScheme.surfaceContainerLow,MaterialTheme.colorScheme.surfaceContainerHigh,
        MaterialTheme.colorScheme.onSurfaceVariant,MaterialTheme.colorScheme.outline)
    fun color(i:Int)=colors[i]
    val brush=Brush.linearGradient(if(fill=="gradient")listOf(color(0),color(1))else List(2){color(if(fill=="solid")1 else 0)})
    Surface(shape=RoundedCornerShape(if(fill=="outline")50.dp else 8.dp),color=Color.Transparent,
        contentColor=color(2),
        border=BorderStroke(if(fill=="outline")2.dp else 1.dp,color(3)),
        modifier=Modifier.semantics{contentDescription="账号头衔：$title"}) {
        Box(Modifier.background(brush)) {
        Text("✦ $title",Modifier.padding(horizontal=if(compact)5.dp else 9.dp,vertical=3.dp),
            style=if(compact)MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium,
            fontFamily=when(font){"serif"->FontFamily.Serif;"mono"->FontFamily.Monospace;else->FontFamily.SansSerif},
            fontWeight=FontWeight(selection?.weight ?: 500),
            fontStyle=if(style?.opt("italic")==true)FontStyle.Italic else FontStyle.Normal)
        }
    }
}
