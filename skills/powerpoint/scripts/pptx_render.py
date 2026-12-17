#!/usr/bin/env python3
"""Render every slide of a .pptx to per-slide PNG images.

Pipeline: LibreOffice (soffice --headless --convert-to pdf) turns the deck
into a PDF, then poppler (pdftoppm, or pdftocairo as an alternate) splits
the PDF into one PNG per slide.

Output is JSON. When both tools are present:
  {"rendered": true, "files": ["render/slide-1.png", ...]}
When either tool is missing the script still exits 0 and reports:
  {"rendered": false, "missing": ["soffice"], "guidance": "..."}
so callers can degrade gracefully (fall back to pptx_read.py --outline).
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile


def find_tools():
    """Return (soffice, splitter, missing).

    EProject 把 LibreOffice 装在 doc-tools 里，用 SOFFICE 环境变量指过去
    （Windows 用 program/soffice.com，soffice.exe 是 GUI 启动器会挂住）。
    """
    soffice = os.environ.get("SOFFICE") or shutil.which("soffice")
    if soffice and not os.path.exists(soffice):
        soffice = None
    splitter = shutil.which("pdftoppm") or shutil.which("pdftocairo")
    missing = []
    if not soffice:
        missing.append("soffice")
    return soffice, splitter, missing


def render(pptx_path, out_dir, prefix, dpi):
    soffice, splitter, missing = find_tools()
    if missing:
        return {
            "rendered": False, "missing": missing,
            "guidance": "Set SOFFICE to the bundled LibreOffice "
                        "(doc-tools/libreoffice/program/soffice.com on "
                        "Windows) or install LibreOffice. Without it, "
                        "verify decks with pptx_read.py --outline instead.",
        }

    os.makedirs(out_dir, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        prof = os.environ.get("LO_PROFILE") or os.path.join(tmp, "lo-profile")
        url = "file:///" + prof.replace("\\", "/")
        proc = subprocess.run(
            [soffice, "--headless", "--norestore", "--nofirststartwizard",
             f"-env:UserInstallation={url}",
             "--convert-to", "pdf", "--outdir", tmp, pptx_path],
            capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=300, check=False)
        pdfs = glob.glob(os.path.join(tmp, "*.pdf"))
        if proc.returncode != 0 or not pdfs:
            raise SystemExit(f"soffice PDF conversion failed: {proc.stderr}")
        pdf = pdfs[0]
        out_prefix = os.path.join(out_dir, prefix)
        # 把 PDF 也留在 out_dir（临时目录马上会被删），方便接着用 pdf 技能核对
        pdf_out = os.path.join(out_dir, prefix + ".pdf")
        try:
            shutil.copyfile(pdf, pdf_out)
            pdf = pdf_out
        except OSError:
            pass

        if splitter:
            proc = subprocess.run(
                [splitter, "-png", "-r", str(dpi), pdf, out_prefix],
                capture_output=True, text=True, encoding="utf-8",
                errors="replace", timeout=300, check=False)
            if proc.returncode != 0:
                raise SystemExit(f"{os.path.basename(splitter)} failed: "
                                 f"{proc.stderr}")
            files = sorted(glob.glob(out_prefix + "*.png"))
            return {"rendered": True, "files": files, "pdf": pdf}

        # 没有 poppler：用 venv 里的 pypdfium2 直接把 PDF 页转 PNG
        try:
            import pypdfium2 as pdfium
            doc = pdfium.PdfDocument(pdf)
            files = []
            scale = max(0.5, float(dpi) / 72.0)
            for i in range(len(doc)):
                img = doc[i].render(scale=scale).to_pil()
                out = f"{out_prefix}{i + 1:02d}.png"
                img.save(out)
                files.append(out)
            return {"rendered": True, "files": files, "pdf": pdf,
                    "via": "pypdfium2"}
        except Exception as exc:  # noqa: BLE001 - report, don't crash
            return {"rendered": False, "pdf": pdf, "missing": ["pdftoppm"],
                    "error": str(exc)[:300],
                    "guidance": "Install poppler (pdftoppm) or pypdfium2 to "
                                "rasterize slides."}


def main(argv=None):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(
        description="Render each slide of a .pptx to a PNG via "
                    "soffice + pdftoppm/pdftocairo.",
        epilog=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pptx", help="path to the .pptx file")
    parser.add_argument("--outdir", default="render",
                        help="directory for PNGs (default: ./render)")
    parser.add_argument("--prefix", default="slide",
                        help="PNG filename prefix (default: slide)")
    parser.add_argument("--dpi", type=int, default=100,
                        help="render resolution (default: 100)")
    args = parser.parse_args(argv)

    result = render(args.pptx, args.outdir, args.prefix, args.dpi)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
