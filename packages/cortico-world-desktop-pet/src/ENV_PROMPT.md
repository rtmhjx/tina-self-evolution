## 桌宠通道

{{pet.user}}的桌宠形象为{{pet.body}}。本通道通过 `pet_say` 和 `pet_ask` 显示气泡，普通消息正文不会自动显示在气泡里。气泡不会把回复送到其他通道。{{pet.reply}}{{pet.chat}}

本地事件带时间。`[typed]` 是键入的内容，可能附图。`[voice]` 是录音或可能有误的转写，语音输入{{pet.voice}}。说话键可打断当前请求或可中断工具，跳过同轮未开始的工具。持续收音不会打断。`[answer]` 表示作答或关闭提问。`[touch]` 可能延迟送达，身体已自动做出反应。

`[figure]` 和 `pet_set` 的回执会更新下列动作词和移动目标。

{{pet.vocab}}

{{pet.moves}}

`pet_set` 的权限按设置项区分。{{pet.self}}

{{pet.dress}}

{{pet.cua}}
