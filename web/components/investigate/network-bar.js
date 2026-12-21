'use client'

import { useState, forwardRef } from 'react'
import {
  ArrowLeft, SkipForward, Play, LayoutGrid, TrendingUp,
  Route, Download, Upload, Trash2, Loader2, Building2, User, UserX,
} from 'lucide-react'
import SpiderWebIcon from '@/components/spider-web-icon'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandInput, CommandList, CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command'
import { shownName } from '@/lib/person-roles'

const Tool = forwardRef(function Tool({ label, pro, isPro, pressed, className = '', children, ...rest }, ref) {
  const name = pro && !isPro ? `${label} (Pro)` : label
  return (
    <button ref={ref} type="button" className={`inv-tool ${className}`} title={name} aria-label={name}
      aria-pressed={pressed === undefined ? undefined : pressed} {...rest}>
      {children}
      {pro && !isPro && <span className="lock" aria-hidden="true">PRO</span>}
    </button>
  )
})

// Owner, 2026-10-08: every network tool is a visible icon with a label on
// hover, never hidden in a menu. On phones the row scrolls on its own.
export default function NetworkBar({
  title, onBack, backLabel, counts, isPro,
  isScanning, manualScanActive, manualStepBusy, hasNodes, skipProxies, setSkipProxies,
  onDeepScan, onNextStep, onAuto, onLayout, onTop,
  nodes, selectedNode, onFindPath, onExport, onImport, onReset,
}) {
  const [pathOpen, setPathOpen] = useState(false)
  return (
    <div className="inv-net-bar lp-nav">
      {onBack && (
        <button type="button" className="lp-btn-outline inv-btn sm" onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" /> <span>{backLabel}</span>
        </button>
      )}
      <div className="inv-net-title">
        <span className="inv-kicker">Rețeaua</span>
        <b>{title || 'Investigație'}</b>
      </div>
      <div className="inv-counts inv-only-d">
        <span><b>{counts.companies}</b> firme</span>
        <span><b>{counts.persons}</b> persoane</span>
        <span><b>{counts.links}</b> legături</span>
        {counts.risk > 0 && <span className="risk" title="Persoane cu 3 sau mai multe firme">⚠ <b>{counts.risk}</b> cu 3+ firme</span>}
      </div>
      <div className="inv-tools" role="toolbar" aria-label="Unelte rețea">
        <button type="button" className="inv-tool primary"
          title={isScanning ? 'Oprește scanarea' : isPro ? 'Deep Scan: scanare automată completă' : 'Deep Scan: scanare pas cu pas'}
          aria-label={isScanning ? 'Oprește scanarea' : 'Deep Scan'}
          onClick={onDeepScan} disabled={(!hasNodes && !isScanning) || manualScanActive}>
          {isScanning ? <Loader2 size={15} className="animate-spin" /> : <SpiderWebIcon size={16} />}
          <span>{isScanning ? 'Stop' : 'Deep Scan'}</span>
        </button>
        <Tool label={skipProxies ? 'Reprezentanții și lichidatorii sunt excluși din rețea (apasă ca să-i incluzi)' : 'Exclude reprezentanții și lichidatorii din rețea'}
          pressed={!!skipProxies} onClick={() => setSkipProxies(!skipProxies)}><UserX size={16} /></Tool>
        <Tool label="Pas următor (scanare manuală)" onClick={onNextStep} disabled={!hasNodes || isScanning || manualStepBusy}>
          {manualStepBusy ? <Loader2 size={16} className="animate-spin" /> : <SkipForward size={16} />}
        </Tool>
        <Tool label="Continuă automat" pro isPro={isPro} onClick={onAuto} disabled={isPro && (!hasNodes || isScanning || manualStepBusy)}><Play size={16} /></Tool>
        <span className="inv-tsep" aria-hidden="true" />
        <Tool label="Aranjare automată" onClick={onLayout} disabled={!hasNodes}><LayoutGrid size={16} /></Tool>
        <Tool label="Top conexiuni și hartă de căldură" onClick={onTop} disabled={!hasNodes}><TrendingUp size={16} /></Tool>
        <Popover open={pathOpen} onOpenChange={setPathOpen}>
          <PopoverTrigger asChild>
            <Tool label="Drum către..." disabled={(nodes?.length || 0) < 2}><Route size={16} /></Tool>
          </PopoverTrigger>
          <PopoverContent className="w-72 p-0 bg-[var(--bg-panel)] border-slate-700" align="end">
            {!selectedNode ? (
              <p className="p-3 text-xs text-slate-400">Selectează întâi un nod în graf, apoi alege destinația. Merge și cu Shift + click pe al doilea nod.</p>
            ) : (
              <Command className="bg-transparent">
                <div className="px-3 pt-2 text-[11px] text-slate-500">Drum de la <b className="text-slate-300">{shownName(selectedNode.data)}</b> către:</div>
                <CommandInput placeholder="Caută nod..." className="text-xs h-9" />
                <CommandList className="max-h-56">
                  <CommandEmpty className="text-xs text-slate-500 py-3 text-center">Niciun nod găsit</CommandEmpty>
                  <CommandGroup>
                    {nodes.filter(n => n.id !== selectedNode.id).map(n => (
                      <CommandItem key={n.id} value={`${shownName(n.data)} ${n.id}`} className="text-xs cursor-pointer"
                        onSelect={() => { onFindPath(selectedNode.id, n.id); setPathOpen(false) }}>
                        {n.type === 'company' ? <Building2 size={11} className="mr-2 shrink-0 opacity-70" /> : <User size={11} className="mr-2 shrink-0 opacity-70" />}
                        <span className="truncate">{shownName(n.data)}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            )}
          </PopoverContent>
        </Popover>
        <span className="inv-tsep" aria-hidden="true" />
        <Tool label="Export JSON" pro isPro={isPro} onClick={onExport} disabled={isPro && !hasNodes}><Download size={16} /></Tool>
        <Tool label="Import JSON" pro isPro={isPro} onClick={onImport}><Upload size={16} /></Tool>
        <span className="inv-tsep" aria-hidden="true" />
        <Tool label="Reset investigație" className="danger" onClick={onReset} disabled={!hasNodes}><Trash2 size={16} /></Tool>
      </div>
    </div>
  )
}
