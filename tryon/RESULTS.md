# CatVTON GPU Worker Results (RTX 4060 Laptop)

## Machine & Setup

- **GPU:** NVIDIA GeForce RTX 4060 Laptop GPU (8,188 MiB VRAM, driver 591.59)
- **Environment:** WSL2 Ubuntu 22.04, Python 3.10.12, PyTorch 2.4.1+cu121, Detectron2 0.6
- **Precision:** `bf16`, `CATVTON_MASK_DEVICE=cuda`
- **Model load time (cold, offline):** 76.2 s
- **Baseline single-piece smoke run (30 steps):** 49.5 s total, **5,003 MiB** peak GPU memory (fits in 8 GB without moving AutoMasker to CPU)
- **Restart script:** `tryon/start_catvton.ps1` (calls `/root/tryon/start_catvton.sh` inside WSL2)

## 20-Look Evaluation (at least 4 consenting participants, closet + shop pieces)

| # | Person | Piece(s) (source: closet/shop) | Steps | Time / piece (s) | Peak VRAM (MiB) | Rating (`good` / `small flaws` / `unusable`) | Notes (face, hands, fit, garment details) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | | | | | | | |
| 2 | | | | | | | |
| 3 | | | | | | | |
| 4 | | | | | | | |
| 5 | | | | | | | |
| 6 | | | | | | | |
| 7 | | | | | | | |
| 8 | | | | | | | |
| 9 | | | | | | | |
| 10 | | | | | | | |
| 11 | | | | | | | |
| 12 | | | | | | | |
| 13 | | | | | | | |
| 14 | | | | | | | |
| 15 | | | | | | | |
| 16 | | | | | | | |
| 17 | | | | | | | |
| 18 | | | | | | | |
| 19 | | | | | | | |
| 20 | | | | | | | |

## Steps Comparison: `TRYON_STEPS=30` vs `50` (5 looks)

| # | Person & Piece | 30 steps time (s) | 50 steps time (s) | Visible quality difference? | Winner |
| --- | --- | --- | --- | --- | --- |
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |
| 4 | | | | | |
| 5 | | | | | |

**Decision:** Keep `TRYON_STEPS=30` if reviewers cannot tell a difference from 50.
