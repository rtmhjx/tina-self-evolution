package net.tina.mobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

class CooLayoutStore(private val backing: BackingStore) {
    interface BackingStore {
        fun read(key: String): String?
        fun write(key: String, value: String)
    }

    data class AgentLayout(val banners: List<String?>, val grid: List<String?>)

    companion object {
        const val MAX_BANNERS = 10
        const val MAX_GRID = 20

        private val defaults = AgentLayout(
            listOf("builtin:provider", "builtin:pet"),
            listOf("builtin:console", "builtin:system", "builtin:screen", "builtin:camera",
                "builtin:audio", "builtin:market", "builtin:notifications"),
        )

        fun fromContext(context: Context): CooLayoutStore {
            val prefs = context.getSharedPreferences("coo_agent_layouts_v1", Context.MODE_PRIVATE)
            return CooLayoutStore(object : BackingStore {
                override fun read(key: String): String? = prefs.getString(key, null)
                override fun write(key: String, value: String) {
                    prefs.edit().putString(key, value).apply()
                }
            })
        }
    }

    fun load(agentId: String): AgentLayout {
        val data = backing.read(agentId)?.let(::JSONObject) ?: return defaults
        fun readSlots(key: String, limit: Int): List<String?> {
            val slots = data.getJSONArray(key)
            return List(minOf(slots.length(), limit)) { if (slots.isNull(it)) null else slots.getString(it).takeUnless { id -> id == "builtin:adapter" } }
        }
        return AgentLayout(readSlots("banners", MAX_BANNERS), readSlots("grid", MAX_GRID))
    }

    fun addBanner(agentId: String, itemId: String): AgentLayout = addBanner(agentId, itemId, null)

    internal fun addBanner(agentId: String, itemId: String, slot: Int?): AgentLayout = update(agentId) {
        copy(banners = banners.addItem(itemId, MAX_BANNERS, slot))
    }

    fun removeBannerAt(agentId: String, index: Int): AgentLayout = update(agentId) {
        copy(banners = banners.removeSlot(index))
    }

    fun moveBanner(agentId: String, from: Int, to: Int): AgentLayout = update(agentId) {
        copy(banners = banners.moveSlot(from, to))
    }

    fun addGrid(agentId: String, itemId: String): AgentLayout = addGrid(agentId, itemId, null)

    internal fun addGrid(agentId: String, itemId: String, slot: Int?): AgentLayout = update(agentId) {
        copy(grid = grid.addItem(itemId, MAX_GRID, slot))
    }

    fun removeGridAt(agentId: String, index: Int): AgentLayout = update(agentId) {
        copy(grid = grid.removeSlot(index))
    }

    fun moveGrid(agentId: String, from: Int, to: Int): AgentLayout = update(agentId) {
        copy(grid = grid.moveSlot(from, to))
    }

    internal fun promoteGridAt(agentId: String, index: Int): AgentLayout = update(agentId) {
        val item = grid.getOrNull(index) ?: return@update this
        val next = banners.addItem(item, MAX_BANNERS, null)
        if (next == banners) this else AgentLayout(next, grid.removeSlot(index))
    }

    fun syncFrom(sourceAgentId: String, targetAgentId: String, targetAvailableIds: Set<String>): AgentLayout {
        val source = load(sourceAgentId)
        fun List<String?>.available(limit: Int) = take(limit).map { it?.takeIf(targetAvailableIds::contains) }
        return save(targetAgentId, AgentLayout(source.banners.available(MAX_BANNERS), source.grid.available(MAX_GRID)))
    }

    private fun update(agentId: String, change: AgentLayout.() -> AgentLayout): AgentLayout =
        save(agentId, load(agentId).change())

    private fun save(agentId: String, layout: AgentLayout): AgentLayout {
        fun List<String?>.encode() = JSONArray().also { array -> forEach { array.put(it ?: JSONObject.NULL) } }
        backing.write(agentId, JSONObject().put("banners", layout.banners.encode()).put("grid", layout.grid.encode()).toString())
        return layout
    }

    private fun List<String?>.addItem(item: String, limit: Int, slot: Int?): List<String?> {
        if (item in this) return this
        if (slot != null && (slot !in indices || this[slot] != null)) return this
        val index = slot ?: indexOf(null)
        return when {
            index >= 0 -> toMutableList().apply { this[index] = item }
            size < limit -> this + item
            else -> this
        }
    }

    private fun List<String?>.removeSlot(index: Int): List<String?> =
        if (index in indices) toMutableList().apply { removeAt(index) } else this

    private fun List<String?>.moveSlot(from: Int, to: Int): List<String?> =
        if (from in indices && to in indices && from != to) toMutableList().apply { add(to, removeAt(from)) } else this
}
