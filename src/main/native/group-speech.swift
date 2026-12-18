import AVFoundation
import Foundation
import Speech

// 每行一条消息，直接写管道，避免等到进程退出才看到中间结果。
func send(_ type: String, text: String? = nil) {
    var message = ["type": type]
    message["text"] = text
    var data = try! JSONEncoder().encode(message)
    data.append(0x0a)
    FileHandle.standardOutput.write(data)
}

func finish(_ type: String, text: String? = nil) -> Never {
    send(type, text: text)
    exit(0)
}

final class Dictation {
    private lazy var engine = AVAudioEngine()
    private let recognizer: SFSpeechRecognizer
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var stopping = false
    private var prefix = ""

    init() {
        // 不支持离线中文的机器无需弹窗，也绝不创建联网识别任务。
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.supportsOnDeviceRecognition else { finish("unavailable") }
        self.recognizer = recognizer
        recognizer.queue = .main
    }

    func authorize() {
        let mic = AVCaptureDevice.authorizationStatus(for: .audio)
        let speech = SFSpeechRecognizer.authorizationStatus()
        guard mic == .authorized || mic == .notDetermined,
              speech == .authorized || speech == .notDetermined else { finish("denied") }
        if mic == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async {
                    guard granted else { finish("denied") }
                    self.authorize()
                }
            }
        } else if speech == .notDetermined {
            SFSpeechRecognizer.requestAuthorization { status in
                DispatchQueue.main.async {
                    guard status == .authorized else { finish("denied") }
                    self.start()
                }
            }
        } else {
            start()
        }
    }

    private func start() {
        let format = engine.inputNode.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { finish("failed") }
        startSegment()
        do {
            try engine.start()
        } catch {
            finish("failed")
        }
        send("ready")
        DispatchQueue.main.asyncAfter(deadline: .now() + 300) { self.stop() }
    }

    private func startSegment() {
        guard recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else { finish("unavailable") }
        let audio = SFSpeechAudioBufferRecognitionRequest()
        audio.requiresOnDeviceRecognition = true
        audio.shouldReportPartialResults = true
        request = audio
        engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            audio.append(buffer)
        }
        task = recognizer.recognitionTask(with: audio) { result, error in
            guard self.request === audio else { return }
            if let result {
                let text = self.prefix + result.bestTranscription.formattedString
                if result.isFinal {
                    self.endSegment(text)
                } else {
                    send("partial", text: text)
                }
            } else if let error = error as NSError? {
                switch (error.domain, error.code) {
                case ("kAFAssistantErrorDomain", 1110): self.endSegment(self.prefix) // 这一段没听到话。
                case ("kAFAssistantErrorDomain", 1700): finish("denied")
                case ("kLSRErrorDomain", 102), ("kLSRErrorDomain", 201): finish("unavailable")
                default: finish("failed")
                }
            }
        }
    }

    private func endSegment(_ text: String) {
        if stopping { finish("final", text: text) }
        // 系统可能在用户停下之前结束一段识别，保留前文，计时仍从第一次开麦算起。
        engine.inputNode.removeTap(onBus: 0)
        prefix = text
        send("partial", text: text)
        startSegment()
    }

    func stop() {
        guard !stopping else { return }
        stopping = true
        guard let request else { finish("final", text: "") }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request.endAudio()
        task?.finish()
    }
}

let dictation = Dictation()
DispatchQueue.global().async {
    while let line = readLine(), line != "stop" {}
    DispatchQueue.main.async { dictation.stop() }
}
dictation.authorize()
RunLoop.main.run()
