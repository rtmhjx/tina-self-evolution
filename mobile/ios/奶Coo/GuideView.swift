import SwiftUI

struct GuideSceneItem: Decodable {
    let icon: String
    let label: String
    var symbol: String {
        switch icon {
        case "computer": return "desktopcomputer"
        case "qr": return "qrcode.viewfinder"
        case "phone": return "iphone"
        case "chat": return "bubble.left.and.bubble.right"
        case "media": return "photo.on.rectangle"
        case "send": return "arrow.up.circle"
        case "pet": return "sparkles"
        case "sync": return "arrow.triangle.2.circlepath"
        case "camera": return "camera"
        case "sliders": return "slider.horizontal.3"
        case "eye": return "eye"
        case "world": return "square.stack.3d.up"
        case "search": return "magnifyingglass"
        case "list": return "list.bullet.rectangle"
        case "bell": return "bell"
        case "check": return "checkmark.circle"
        case "document": return "doc.text"
        case "share": return "square.and.arrow.up"
        case "link": return "link"
        case "question": return "questionmark.circle"
        default: return "circle"
        }
    }
}

struct GuideStep: Decodable { let title: String; let detail: String }
struct GuideScreenRow: Decodable { let label: String; let kind: String }
struct GuideScreen: Decodable { let title: String; let rows: [GuideScreenRow] }
struct GuideChapter: Decodable, Identifiable {
    let id: String
    let number: String
    let title: String
    let subtitle: String
    let icon: String
    let scene: [GuideSceneItem]
    let screen: GuideScreen
    let steps: [GuideStep]
    let notes: [String]
    let button: String
    let page: String
    var symbol: String { GuideSceneItem(icon: icon, label: "").symbol }
}

struct GuideBook: Decodable {
    let version: String
    let title: String
    let subtitle: String
    let intro: String
    let chapters: [GuideChapter]
    static let current: GuideBook? = {
        guard let url = Bundle.main.url(forResource: "GuideContent", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(GuideBook.self, from: data)
    }()
    static func chapter(_ id: String) -> GuideChapter? { current?.chapters.first { $0.id == id } }
}

private let guideMint = Color(red: 0.31, green: 0.88, blue: 0.68)
private let guidePaper = Color(red: 0.96, green: 0.85, blue: 0.51)

struct GuideHomeView: View {
    let select: (GuideChapter) -> Void
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                HStack(alignment: .center, spacing: 15) {
                    Image("MilkMark").resizable().scaledToFit().frame(width: 58, height: 58)
                        .clipShape(RoundedRectangle(cornerRadius: 15))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 5) {
                        Text("从这里开始").font(.caption.weight(.semibold)).foregroundStyle(guideMint)
                        Text("奶coo 使用指南").font(.title2.weight(.bold)).accessibilityAddTraits(.isHeader)
                        Text("一步一步，让手机连上 Coo。 ").font(.subheadline).foregroundStyle(.secondary)
                    }
                }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 20))
                if let book = GuideBook.current {
                    Text(book.intro).font(.footnote).foregroundStyle(.secondary)
                    VStack(spacing: 9) {
                        ForEach(book.chapters) { chapter in
                            Button { select(chapter) } label: {
                                HStack(spacing: 13) {
                                    Image(systemName: chapter.symbol).font(.title3).foregroundStyle(guideMint)
                                        .frame(width: 40, height: 40).background(guideMint.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                                        .accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(chapter.title).font(.headline).foregroundStyle(.primary)
                                        Text(chapter.subtitle).font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer(minLength: 4)
                                    Text(chapter.number).font(.caption.monospacedDigit()).foregroundStyle(guidePaper)
                                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                }.padding(13).frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Color.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 16))
                                    .contentShape(Rectangle())
                            }.buttonStyle(.plain).accessibilityElement(children: .combine)
                        }
                    }
                } else {
                    Text("指南暂不可用，请检查安装包是否包含 GuideContent.json。")
                        .foregroundStyle(.secondary)
                }
            }.frame(maxWidth: 720, alignment: .leading).padding(18)
        }.navigationTitle("使用指南").navigationBarTitleDisplayMode(.inline)
    }
}

struct GuideDetailView: View {
    let chapter: GuideChapter
    let open: (String) -> Void
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("使用指南  /  \(chapter.number)").font(.caption.weight(.semibold)).foregroundStyle(guideMint)
                    Text(chapter.title).font(.largeTitle.weight(.bold)).accessibilityAddTraits(.isHeader)
                    Text(chapter.subtitle).font(.subheadline).foregroundStyle(.secondary)
                }
                HStack(alignment: .top, spacing: 2) {
                    ForEach(Array(chapter.scene.enumerated()), id: \.offset) { index, item in
                        VStack(spacing: 8) {
                            Image(systemName: item.symbol).font(.title2).foregroundStyle(guideMint)
                                .frame(width: 50, height: 50).background(guideMint.opacity(0.12), in: RoundedRectangle(cornerRadius: 15))
                                .accessibilityHidden(true)
                            Text(item.label).font(.caption).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                        }.frame(maxWidth: .infinity)
                        if index < chapter.scene.count - 1 {
                            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).foregroundStyle(guidePaper)
                                .padding(.top, 18).accessibilityHidden(true)
                        }
                    }
                }.padding(.vertical, 18).padding(.horizontal, 8)
                    .background(Color.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 18))
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Label("页面示意", systemImage: "rectangle.portrait").font(.subheadline.weight(.semibold))
                        Spacer()
                        Text("示意图不可点击").font(.caption2).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text(chapter.screen.title).font(.subheadline.weight(.semibold)).padding(.bottom, 3)
                        ForEach(chapter.screen.rows.indices, id: \.self) { index in
                            let row = chapter.screen.rows[index]
                            HStack(spacing: 8) {
                                Text(row.label).font(.caption).fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if row.kind == "action" { Image(systemName: "chevron.right").font(.caption2).accessibilityHidden(true) }
                                if row.kind == "toggle" { Image(systemName: "circle.fill").font(.caption2).foregroundStyle(guideMint).accessibilityHidden(true) }
                            }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
                                .foregroundStyle(row.kind == "action" ? guideMint : Color.primary)
                                .background(Color.white.opacity(row.kind == "action" ? 0.08 : 0.045), in: RoundedRectangle(cornerRadius: 9))
                        }
                    }.padding(13).background(Color.black.opacity(0.24), in: RoundedRectangle(cornerRadius: 14))
                }
                Text("怎么做").font(.headline).accessibilityAddTraits(.isHeader)
                VStack(alignment: .leading, spacing: 20) {
                    ForEach(chapter.steps.indices, id: \.self) { index in
                        HStack(alignment: .top, spacing: 12) {
                            Text("\(index + 1)").font(.caption.weight(.bold)).foregroundStyle(.black)
                                .frame(width: 25, height: 25).background(guideMint, in: Circle())
                            VStack(alignment: .leading, spacing: 5) {
                                Text(chapter.steps[index].title).font(.subheadline.weight(.semibold))
                                Text(chapter.steps[index].detail).font(.subheadline).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                if !chapter.notes.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        Label("记住这些", systemImage: "lightbulb").font(.subheadline.weight(.semibold)).foregroundStyle(guidePaper)
                        ForEach(chapter.notes.indices, id: \.self) { index in
                            Text("• " + chapter.notes[index]).font(.footnote).foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                        .background(guidePaper.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
                }
                Button { open(chapter.page) } label: {
                    HStack { Text(chapter.button).fontWeight(.semibold); Spacer(); Image(systemName: "arrow.right") }
                        .padding(16).frame(maxWidth: .infinity).background(guideMint, in: RoundedRectangle(cornerRadius: 16))
                        .foregroundStyle(.black)
                }.buttonStyle(.plain)
            }.frame(maxWidth: 720, alignment: .leading).padding(20)
        }.navigationTitle(chapter.title).navigationBarTitleDisplayMode(.inline)
    }
}
