import SwiftUI
import PhotosUI
import AVFoundation
import AVKit
import ImageIO
import UIKit

enum ImagePreparation {
    static func jpeg(_ data: Data, maxDimension: Int = 2048, quality: CGFloat = 0.84) throws -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxDimension
              ] as CFDictionary),
              let result = UIImage(cgImage: image).jpegData(compressionQuality: quality), !result.isEmpty else { throw CooError.mediaInvalid }
        guard result.count <= 8 * 1024 * 1024 else { throw CooError.mediaTooLarge }
        return result
    }
}

struct CameraPhotoPicker: UIViewControllerRepresentable {
    let onImage: (Data) -> Void
    @Environment(\.dismiss) private var dismiss
    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let controller = UIImagePickerController()
        controller.sourceType = .camera; controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) { }
    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let parent: CameraPhotoPicker
        init(parent: CameraPhotoPicker) { self.parent = parent }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.9) { parent.onImage(data) }
            parent.dismiss()
        }
    }
}

@MainActor final class VoiceRecorder: NSObject, ObservableObject, AVAudioRecorderDelegate {
    @Published var recording = false
    @Published var finished = false
    @Published var error: String?
    private var recorder: AVAudioRecorder?
    private var file: URL?
    private var active = true
    private var permissionGeneration = 0
    func start() {
        guard active else { return }
        permissionGeneration += 1; let generation = permissionGeneration
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] allowed in
            Task { @MainActor in
                guard let self = self, self.active, self.permissionGeneration == generation else { return }
                guard allowed else { DiagnosticLog.shared.record(.media, [.action: .label(.prepare), .category: .label(.audio), .result: .label(.denied)]); self.error = "请在系统设置中允许麦克风。"; return }
                do {
                    let session = AVAudioSession.sharedInstance()
                    try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetooth])
                    try session.setActive(true)
                    let url = FileManager.default.temporaryDirectory.appendingPathComponent("coo-voice-\(UUID().uuidString).m4a")
                    let r = try AVAudioRecorder(url: url, settings: [AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                        AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 48000])
                    r.delegate = self; guard r.record(forDuration: 60) else { throw CooError.mediaInvalid }
                    self.file = url; self.recorder = r; self.recording = true; self.finished = false; self.error = nil
                    DiagnosticLog.shared.record(.media, [.action: .label(.started), .category: .label(.audio), .result: .label(.succeeded)])
                } catch { DiagnosticLog.shared.record(.media, [.action: .label(.started), .category: .label(.audio), .result: .label(.failed), .code: .number((error as NSError).code)]); self.error = error.localizedDescription }
            }
        }
    }
    func stop() {
        recorder?.stop(); recording = false; finished = file != nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        Task { @MainActor in
            self.recording = false; self.finished = flag && self.file != nil
            DiagnosticLog.shared.record(.media, [.action: .label(.stopped), .category: .label(.audio), .result: .label(flag ? .succeeded : .failed)])
            if !flag { self.error = "录音未能保存，请重试。" }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
    func data() throws -> Data { guard let file = file, finished else { throw CooError.mediaInvalid }; return try Data(contentsOf: file) }
    func suspend() { active = false; permissionGeneration += 1; if recording { stop() } }
    func resume() { active = true }
    func close() { suspend() }
}

struct VoiceRecorderView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var store: CooStore
    @StateObject private var voice = VoiceRecorder()
    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                Spacer()
                Image(systemName: voice.recording ? "waveform" : "mic.circle.fill")
                    .font(.system(size: 64)).foregroundStyle(voice.recording ? .orange : .mint)
                Text(voice.recording ? "正在录音，最长 60 秒" : voice.finished ? "录音已准备好" : "录一段语音")
                    .font(.title3.weight(.semibold))
                if let error = voice.error { Text(error).font(.footnote).foregroundStyle(.orange) }
                if voice.recording {
                    Button("结束录音") { voice.stop() }.buttonStyle(.borderedProminent)
                } else if voice.finished {
                    Button("发送语音") {
                        do { let data = try voice.data(); Task { if await store.sendMedia(data, mime: "audio/mp4", label: "[语音]") { dismiss() } } }
                        catch { voice.error = error.localizedDescription }
                    }.buttonStyle(.borderedProminent).disabled(!store.canSend)
                    Button("重新录制") { voice.start() }.buttonStyle(.bordered)
                } else { Button("开始录音") { voice.start() }.buttonStyle(.borderedProminent) }
                Spacer()
            }.padding().navigationTitle("语音消息").navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { voice.close(); dismiss() } } }
                .onDisappear { voice.close() }
                .onChange(of: scenePhase) { phase in if phase == .active { voice.resume() } else { voice.suspend() } }
        }
    }
}

struct AttachmentView: View {
    @EnvironmentObject private var store: CooStore
    let id: String
    @State private var media: MediaPayload?
    @State private var error: String?
    @State private var retry = 0
    @State private var audioPlayer: AVAudioPlayer?
    @State private var videoPlayer: AVPlayer?
    @State private var shareURL: URL?
    @State private var enlarged = false
    var body: some View {
        VStack(alignment: .leading) {
            if let media = media {
                if media.mime.hasPrefix("image/"), let image = UIImage(data: media.data) {
                    Button { enlarged = true } label: {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: 240, maxHeight: 280).clipShape(RoundedRectangle(cornerRadius: 14))
                    }.buttonStyle(.plain)
                    .sheet(isPresented: $enlarged) {
                        NavigationStack { ScrollView([.horizontal, .vertical]) { Image(uiImage: image).resizable().scaledToFit() }
                            .navigationTitle("图片").navigationBarTitleDisplayMode(.inline)
                            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { enlarged = false } } } }
                    }
                } else if media.mime.hasPrefix("audio/") {
                    Button(action: { do {
                        let session = AVAudioSession.sharedInstance(); try session.setCategory(.playback, mode: .spokenAudio); try session.setActive(true)
                        let p = try AVAudioPlayer(data: media.data); audioPlayer = p; p.play()
                    } catch { self.error = "无法播放这段语音。" } },
                           label: { Label("播放语音", systemImage: "play.circle.fill") }).buttonStyle(.bordered)
                } else if media.mime.hasPrefix("video/"), let videoPlayer = videoPlayer {
                    VideoPlayer(player: videoPlayer).frame(width: 240, height: 150).clipShape(RoundedRectangle(cornerRadius: 14))
                } else { Text(media.fileName ?? "附件：\(media.mime)").font(.caption) }
                if let url = shareURL { ShareLink(item: url) { Label("打开或保存附件", systemImage: "square.and.arrow.up") }.font(.caption) }
            } else if let error = error {
                Button("\(error) · 重试") { self.error = nil; retry += 1 }.font(.caption)
            } else { ProgressView().controlSize(.small) }
        }.task(id: retry) {
            do {
                let value = try await store.loadMedia(id: id); media = value
                let fallback: String
                switch value.mime {
                case "application/pdf": fallback = "attachment.pdf"
                case "text/plain": fallback = "attachment.txt"
                case "application/zip": fallback = "attachment.zip"
                case "image/jpeg": fallback = "photo.jpg"
                case "image/png": fallback = "photo.png"
                case "audio/mp4": fallback = "voice.m4a"
                case "audio/mpeg": fallback = "voice.mp3"
                default: fallback = value.mime.hasPrefix("video/") ? "video.mp4" : "coo-attachment"
                }
                let name = value.fileName ?? fallback
                let directory = FileManager.default.temporaryDirectory.appendingPathComponent("coo-share-\(value.sha256)", isDirectory: true)
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let base = (name.replacingOccurrences(of: "\\", with: "_") as NSString).lastPathComponent
                let safe = base == "." || base == ".." || base.isEmpty ? "coo-attachment" : base
                let url = directory.appendingPathComponent(safe); try value.data.write(to: url, options: .atomic); shareURL = url
                if value.mime.hasPrefix("video/") { videoPlayer = AVPlayer(url: url) }
            }
            catch { self.error = "附件暂不可用" }
        }.onDisappear { audioPlayer?.stop(); videoPlayer?.pause() }
    }
}
