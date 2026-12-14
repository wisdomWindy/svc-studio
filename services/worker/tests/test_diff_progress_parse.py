"""扩散训练进度行解析：必须能拿到 step/loss。"""
from svc_bridge.commands import train

LINE = "epoch: 791 |   1/  8 | logs/44k/diffusion | batch/s: 5.51 | lr: 0.0001 | loss: 0.033 | time: 0:24:15.7 | step: 6330"


def test_parse_diffusion_step_line():
    parsed = train._parse_step(LINE)
    assert parsed is not None
    assert parsed["step"] == 6330
    assert parsed["losses"] == [0.033]
    assert parsed["epoch"] == 791
    assert parsed["batch"] == 1 and parsed["batches"] == 8
