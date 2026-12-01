// OmiOpus.swift: the Omi pendant's Opus frames to 16 kHz mono Int16 samples (2026-11-21), with
// Apple's own Opus decoder (AudioToolbox, kAudioFormatOpus; iOS 11 and macOS 10.13 or later), so
// no codec library is added. One frame in, 320 samples (20 ms) out. A lost frame (nil) is 20 ms
// of silence, so the recording keeps its timing. Unit tested on a Mac by ios/scripts/test-omi.sh
// with frames from libopus at the firmware's settings.

import AVFoundation
import Foundation

final class OmiOpusDecoder {
    static let sampleRate = 16000.0
    static let frameSamples = 320

    private let inFormat: AVAudioFormat
    private let outFormat: AVAudioFormat
    private var converter: AVAudioConverter
    private(set) var decoded = 0
    private(set) var failed = 0
    private(set) var filled = 0
    private(set) var lastError = ""

    init?() {
        var asbd = AudioStreamBasicDescription(mSampleRate: Self.sampleRate, mFormatID: kAudioFormatOpus, mFormatFlags: 0,
                                               mBytesPerPacket: 0, mFramesPerPacket: UInt32(Self.frameSamples), mBytesPerFrame: 0,
                                               mChannelsPerFrame: 1, mBitsPerChannel: 0, mReserved: 0)
        guard let inF = AVAudioFormat(streamDescription: &asbd),
              let outF = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate, channels: 1, interleaved: true),
              let c = AVAudioConverter(from: inF, to: outF) else { return nil }
        inFormat = inF
        outFormat = outF
        converter = c
    }

    /// One Opus frame (nil or empty: lost) to its samples.
    func decode(_ frame: Data?) -> [Int16] {
        guard let frame, !frame.isEmpty else {
            filled += 1
            return [Int16](repeating: 0, count: Self.frameSamples)
        }
        let input = AVAudioCompressedBuffer(format: inFormat, packetCapacity: 1, maximumPacketSize: frame.count)
        frame.withUnsafeBytes { raw in
            if let base = raw.baseAddress { input.data.copyMemory(from: base, byteCount: frame.count) }
        }
        input.packetDescriptions?[0] = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0,
                                                                    mDataByteSize: UInt32(frame.count))
        input.packetCount = 1
        input.byteLength = UInt32(frame.count)
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: AVAudioFrameCount(Self.frameSamples * 3)) else { return [] }
        var fed = false
        var err: NSError?
        let st = converter.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return input
        }
        guard st != .error, err == nil, let ch = out.int16ChannelData?[0] else {
            failed += 1
            lastError = err.map { "\($0.domain) \($0.code)" } ?? "status \(st.rawValue)"
            return [Int16](repeating: 0, count: Self.frameSamples)
        }
        decoded += 1
        let got = Array(UnsafeBufferPointer(start: ch, count: Int(out.frameLength)))
        // The decoder's first frame comes out short (its start-up delay): padded in front, so
        // every frame is 20 ms and the recording keeps its timing.
        if got.count < Self.frameSamples { return [Int16](repeating: 0, count: Self.frameSamples - got.count) + got }
        return got
    }

    /// A fresh decoder state (a new stream after a reconnect).
    func reset() { converter.reset() }
}
