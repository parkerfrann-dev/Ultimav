import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { PYTHON_EXPORT_FILES } from '../lib/pythonExport';

export function PythonExportPanel() {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [copiedFile, setCopiedFile] = useState<string | null>(null);

  const activeFile = PYTHON_EXPORT_FILES[selectedIdx] ?? PYTHON_EXPORT_FILES[0];

  const handleCopy = async (filename: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedFile(filename);
      setTimeout(() => setCopiedFile(null), 1800);
    } catch {
      // Fallback ignored cleanly
    }
  };

  const handleDownload = (filename: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-800/80">
        <h1 className="font-[var(--font-display)] text-xl font-semibold text-slate-100">
          Backend Python opcional
        </h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Archivos listos para auto-alojar con FastAPI (<span className="font-mono text-slate-300">/api/analysis</span>,{' '}
          <span className="font-mono text-slate-300">/api/discord</span>) y bot Discord con comandos{' '}
          <span className="font-mono text-slate-300">!btc</span>,{' '}
          <span className="font-mono text-slate-300">!dxy</span> y{' '}
          <span className="font-mono text-slate-300">!backtest</span>.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-4 space-y-2">
          {PYTHON_EXPORT_FILES.map((file, idx) => (
            <button
              key={file.filename}
              type="button"
              onClick={() => setSelectedIdx(idx)}
              className={`w-full text-left p-3.5 rounded-xl border transition-colors cursor-pointer ${
                idx === selectedIdx
                  ? 'border-blue-500/50 bg-blue-500/10'
                  : 'border-slate-800/80 bg-[#0E1118] hover:border-slate-700'
              }`}
            >
              <div className="font-mono text-xs font-semibold text-slate-100">
                {file.filename}
              </div>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                {file.description}
              </p>
            </button>
          ))}

          <div className="pt-3 text-xs text-slate-400 space-y-1.5 px-1">
            <p className="font-medium text-slate-300">Inicio rápido local</p>
            <p className="font-mono text-[11px] text-slate-400">
              pip install -r requirements.txt
            </p>
            <p className="font-mono text-[11px] text-slate-400">
              uvicorn main:app --port 8000
            </p>
            <p className="font-mono text-[11px] text-slate-400">
              python bot.py
            </p>
          </div>
        </div>

        <section className="lg:col-span-8 rounded-xl border border-slate-800/80 bg-[#0E1118] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/70">
            <span className="font-mono text-xs font-semibold text-slate-200">
              {activeFile.filename}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(activeFile.filename, activeFile.content)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg border border-slate-700 bg-[#151924] hover:bg-slate-800 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedFile === activeFile.filename ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedFile === activeFile.filename ? 'Copiado' : 'Copiar'}
              </button>
              <button
                type="button"
                onClick={() => handleDownload(activeFile.filename, activeFile.content)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg btn-neon-primary transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                Descargar
              </button>
            </div>
          </div>

          <pre className="p-4 overflow-x-auto max-h-[540px] overflow-y-auto text-[12px] font-mono leading-relaxed text-slate-300 bg-[#07080D]">
            {activeFile.content}
          </pre>
        </section>
      </div>
    </div>
  );
}
