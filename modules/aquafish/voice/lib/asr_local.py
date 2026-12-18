# aquavoice 本地识别（faster-whisper）一次性子进程脚本。
# 用法：python asr_local.py <模型目录> < WAV文件字节
# 输出：stdout 最后一行 JSON {"text": "..."}；诊断信息全部走 stderr。
# 模型来自用户面试助手已下好的目录（faster-whisper CTranslate2 格式，cpu/int8）。
import io
import json
import sys

import numpy as np


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: python asr_local.py <模型目录> < wav字节", file=sys.stderr)
        return 2
    model_dir = sys.argv[1]
    wav = sys.stdin.buffer.read()
    if len(wav) < 100:
        print("输入 WAV 太短", file=sys.stderr)
        return 2
    try:
        from faster_whisper import WhisperModel
    except Exception as e:  # noqa: BLE001
        print(f"faster_whisper 导入失败（检查 python 环境）: {e}", file=sys.stderr)
        return 3
    try:
        m = WhisperModel(model_dir, device="cpu", compute_type="int8")
        segs, _info = m.transcribe(
            io.BytesIO(wav),
            language="zh",
            beam_size=1,
            condition_on_previous_text=False,
            vad_filter=True,
        )
        text = "".join(s.text for s in segs).strip()
        print(json.dumps({"text": text}, ensure_ascii=False))
        return 0
    except Exception as e:  # noqa: BLE001
        print(f"识别失败: {e}", file=sys.stderr)
        return 4


if __name__ == "__main__":
    sys.exit(main())
