"""Has the owner finished his turn? Pipecat's Smart Turn v3.2 (8 MB, BSD-2) on the CPU.

It hears how a phrase ends (intonation, a trailing "and...", a filler) rather than reading words,
so a thinking pause mid-sentence no longer ends the turn and a plainly finished question doesn't
wait out the full quiet. Input: the turn's audio at 16 kHz (its last 8 s are used). Output: the
probability that the turn is complete. Features are Whisper's 80-band log-mel (faster-whisper's
own extractor, matching transformers' WhisperFeatureExtractor(chunk_length=8, do_normalize=True)).
"""
import os

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "models", "smart-turn", "smart-turn-v3.2-cpu.onnx")
N = 8 * 16000


class SmartTurn:
    def __init__(self, path=PATH):
        import onnxruntime as ort
        from faster_whisper.feature_extractor import FeatureExtractor
        o = ort.SessionOptions()
        o.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        o.inter_op_num_threads = 1
        o.intra_op_num_threads = 2
        o.log_severity_level = 3
        o.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(path, sess_options=o, providers=["CPUExecutionProvider"])
        self.fe = FeatureExtractor(feature_size=80, sampling_rate=16000, hop_length=160, chunk_length=8, n_fft=400)

    def features(self, audio):
        a = np.asarray(audio, dtype="float32")[-N:]
        if len(a) < N:  # padded at the start, as the model was trained
            a = np.pad(a, (N - len(a), 0))
        a = (a - a.mean()) / np.sqrt(a.var() + 1e-7)
        mel = self.fe(a, padding=0)  # (80, 801): Whisper drops the last frame
        return mel[:, :800][None].astype("float32")

    def __call__(self, audio):
        out = self.sess.run(None, {"input_features": self.features(audio)})
        return float(np.ravel(out[0])[0])
