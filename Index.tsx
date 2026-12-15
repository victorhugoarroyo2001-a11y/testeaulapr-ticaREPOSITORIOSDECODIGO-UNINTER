import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { supabase } from '@/integrations/supabase/client';
import { fetchAllRows } from '@/lib/supabase-helpers';
import { equalsNormalized, cn } from '@/lib/utils';
import { fetchConsultants } from '@/lib/sheets';
import { parseCSV, type CSVData } from '@/lib/csv-parser';
import { findCorruptedEncodingText, readCsvFile } from '@/lib/csv-encoding';
import { parseExclusionFile } from '@/lib/phone-extractor';
import { buildPayload, firstName, NAME_COLUMN_REGEX } from '@/lib/payload-builder';
import { formatPhone, getCostPerMessage, type Consultant } from '@/lib/constants';
import { invokeSendDispatchKeepalive } from '@/lib/dispatch-fetch';
import { analyzeTemplate, previewBodyText, type TemplateInfo, type TemplateAnalysis } from '@/lib/template-analyzer';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Progress } from '@/components/ui/progress';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Upload, Play, Pause, RefreshCw, Eye, Send, CheckCircle2, XCircle, Phone, Image, Type, MousePointerClick, Sparkles, TestTube2, Calendar, FlaskConical, Split } from 'lucide-react';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { toast } from 'sonner';
import { ConsultantCombobox } from '@/components/ConsultantCombobox';
import { TemplateCombobox } from '@/components/TemplateCombobox';
import { DispatchStepper } from '@/components/DispatchStepper';
import { InvalidPhonesDialog } from '@/components/InvalidPhonesDialog';
import { ErrorGroups } from '@/components/ErrorGroups';
import { TestSendDialog } from '@/components/TestSendDialog';
import { ScheduleDispatchDialog } from '@/components/ScheduleDispatchDialog';
import { ConfirmDispatchDialog, type DispatchSummary } from '@/components/ConfirmDispatchDialog';
import { CancelCountdownOverlay } from '@/components/CancelCountdownOverlay';
import { SplitDispatchDialog } from '@/components/SplitDispatchDialog';
import { isWatiAccount, buildSplitChunks, LARGE_BASE_RECOMMENDATION_THRESHOLD, type SplitPart } from '@/lib/split-utils';
import { suggestColumnForVariable } from '@/lib/variable-suggester';

type DispatchStatus = 'idle' | 'running' | 'paused' | 'done';

interface DispatchResult {
  phone: string;
  status: 'success' | 'error';
  error?: string;
}

export default function Campaigns() {
  const { user, profile, isAdmin } = useAuth();

  const [consultants, setConsultants] = useState<Consultant[]>([]);
  const [selectedConsultant, setSelectedConsultant] = useState<Consultant | null>(null);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [selectedTemplate, setSelectedTemplate] = useState<TemplateInfo | null>(null);
  const [templateAnalysis, setTemplateAnalysis] = useState<TemplateAnalysis | null>(null);
  const [loadingTemplates, setLoadingTemplates] = useState(false);

  // Auto-detected config
  const [imageUrl, setImageUrl] = useState('');
  const [varMappings, setVarMappings] = useState<Record<number, string>>({});
  const [webhookMode, setWebhookMode] = useState<'producao' | 'teste'>('producao');
  const [campaignName, setCampaignName] = useState('');
  const [curso, setCurso] = useState('');
  const [tipo, setTipo] = useState<'marketing' | 'utilidade'>('marketing');

  // CSV
  const [csvData, setCsvData] = useState<CSVData | null>(null);
  const [csvFileName, setCsvFileName] = useState<string>('');
  const [phoneColumn, setPhoneColumn] = useState('');
  // Checkbox "essa coluna é um nome?" → usa só primeiro nome na variável
  const [nameOnlyVars, setNameOnlyVars] = useState<Record<number, boolean>>({});

  // Exclusion
  const [excludeDays, setExcludeDays] = useState(0);
  const [excludedPhones, setExcludedPhones] = useState<Set<string>>(new Set());
  const [loadingExclusions, setLoadingExclusions] = useState(false);
  // Custom exclusion bases (uploaded by user) - SUPORTA MÚLTIPLOS ARQUIVOS
  const [customExclusions, setCustomExclusions] = useState<{
    fileName: string;
    phones: Set<string>;
    diagnostics: {
      totalRows: number;
      invalidRows: number;
      columnHits: { column: string; count: number }[];
      sample: string[];
      encoding?: string;
      sheetName?: string;
    };
  }[]>([]);

  // Dispatch
  const [dispatchStatus, setDispatchStatus] = useState<DispatchStatus>('idle');
  const [results, setResults] = useState<DispatchResult[]>([]); // only last 6 for display
  const allResultsRef = useRef<DispatchResult[]>([]); // full list for retry
  const [successCount, setSuccessCount] = useState(0);
  const [errorCount, setErrorCount] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(0);
  const pauseRef = useRef(false);
  const abortRef = useRef(false);
  const campaignIdRef = useRef<string | null>(null);
  const dispatchingRef = useRef(false); // guard contra double-click
  const navigate = useNavigate();
  const [postDispatchModal, setPostDispatchModal] = useState<
    | { kind: 'success' | 'test' | 'error'; count: number; msg?: string }
    | null
  >(null);

  // UI: inválidos / duplicatas / teste
  const [invalidEntries, setInvalidEntries] = useState<{ raw: string; row: number }[]>([]);
  const [showInvalidDialog, setShowInvalidDialog] = useState(false);
  const [keepDuplicates, setKeepDuplicates] = useState(false);
  const [showTestDialog, setShowTestDialog] = useState(false);
  const [showScheduleDialog, setShowScheduleDialog] = useState(false);
  const [dispatchMode, setDispatchMode] = useState<'agora' | 'agendar'>('agora');
  const [showSplitDialog, setShowSplitDialog] = useState(false);
  // Auto-sugestões aceitas (variável → coluna sugerida)
  const [suggestions, setSuggestions] = useState<Record<number, { column: string; reason: string }>>({});

  // 1) Confirmação estática (sem timer) dos dados do disparo
  const [confirmDispatch, setConfirmDispatch] = useState<{ summary: DispatchSummary; resolve: (ok: boolean) => void } | null>(null);
  const askConfirmation = (summary: DispatchSummary): Promise<boolean> =>
    new Promise((resolve) => setConfirmDispatch({ summary, resolve }));

  // 2) Overlay com cronômetro de 15s pra cancelar APÓS confirmar
  const [cancelCountdown, setCancelCountdown] = useState<{ resolve: (ok: boolean) => void } | null>(null);
  const awaitCancelWindow = (): Promise<boolean> =>
    new Promise((resolve) => setCancelCountdown({ resolve }));

  useEffect(() => {
    fetchConsultants()
      .then((data) => {
        if (!isAdmin && profile?.equipe) {
          setConsultants(data.filter((c) => !c.equipe || equalsNormalized(c.equipe, profile.equipe)));
        } else {
          setConsultants(data);
        }
      })
      .catch((err) => {
        toast.error(err.message || 'Erro ao carregar consultores', { duration: 8000 });
      });
  }, [isAdmin, profile]);

  // Fetch excluded phones when excludeDays changes
  useEffect(() => {
    if (excludeDays <= 0) {
      setExcludedPhones(new Set());
      return;
    }
    setLoadingExclusions(true);
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - excludeDays);

    fetchAllRows(() =>
      supabase
        .from('dispatch_exclusions')
        .select('telefone')
        .gte('dispatched_at', cutoff.toISOString())
    )
      .then((rows) => {
        setExcludedPhones(new Set(rows.map((r: any) => r.telefone)));
      })
      .catch(() => {
        toast.error('Erro ao buscar exclusões');
        setExcludedPhones(new Set());
      })
      .finally(() => setLoadingExclusions(false));
  }, [excludeDays]);

  const handleSelectConsultant = useCallback(async (phoneId: string) => {
    const c = consultants.find((x) => x.idTelefoneMeta === phoneId);
    if (!c) return;
    setSelectedConsultant(c);
    setSelectedTemplate(null);
    setTemplateAnalysis(null);
    setTemplates([]);
    setLoadingTemplates(true);

    try {
      const { data, error } = await supabase.functions.invoke('fetch-templates', {
        body: { userId: c.idUsuarioMeta, bmSigla: c.siglaConta },
      });
      if (error) throw error;
      const tpls = data?.templates || [];
      if (tpls.length === 0) {
        toast.warning(`Nenhum template encontrado para o consultor "${c.nome}" na conta ${c.siglaConta}. Verifique se os templates estão aprovados na Meta.`, { duration: 6000 });
      } else {
        const approved = tpls.filter((t: any) => t.status === 'APPROVED').length;
        const pending = tpls.length - approved;
        if (pending > 0) {
          toast.info(`${approved} template(s) aprovado(s) e ${pending} pendente(s)/rejeitado(s) encontrado(s)`);
        }
      }
      setTemplates(tpls);
    } catch (err: any) {
      const msg = err.message || 'Erro desconhecido';
      if (msg.includes('404') || msg.includes('not found')) {
        toast.error(`Conta BM "${c.siglaConta}" não encontrada. Verifique se a sigla está cadastrada nas configurações.`, { duration: 8000 });
      } else if (msg.includes('token') || msg.includes('auth') || msg.includes('401')) {
        toast.error(`Token da conta "${c.siglaConta}" inválido ou expirado. Atualize o token nas configurações.`, { duration: 8000 });
      } else {
        toast.error(`Erro ao buscar templates: ${msg}`, { duration: 8000 });
      }
    } finally {
      setLoadingTemplates(false);
    }
  }, [consultants]);

  const handleSelectTemplate = (name: string) => {
    const t = templates.find((x) => x.name === name);
    if (!t) return;
    setSelectedTemplate(t);
    const analysis = analyzeTemplate(t);
    setTemplateAnalysis(analysis);
    setImageUrl('');
    setVarMappings({});

    // Auto-detect tipo from template category (Meta returns UTILITY | MARKETING | AUTHENTICATION)
    const cat = (t.category || '').toUpperCase();
    if (cat === 'UTILITY') {
      setTipo('utilidade');
    } else {
      // MARKETING / AUTHENTICATION / unknown → cobrar como marketing (mais conservador)
      setTipo('marketing');
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Validate file type
    const validExtensions = ['.csv', '.txt'];
    const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
    if (!validExtensions.includes(ext)) {
      toast.error(`Formato de arquivo inválido: "${ext}". Aceitos: .csv e .txt`, { duration: 6000 });
      return;
    }

    // Validate file size (max 10MB)
    if (file.size > 10 * 1024 * 1024) {
      toast.error(`Arquivo muito grande (${(file.size / 1024 / 1024).toFixed(1)}MB). Tamanho máximo: 10MB`, { duration: 6000 });
      return;
    }

    if (file.size === 0) {
      toast.error('O arquivo está vazio (0 bytes). Verifique se salvou corretamente.', { duration: 6000 });
      return;
    }

    try {
      const { text, encoding } = await readCsvFile(file);
      const parsed = parseCSV(text);
      const corruptedSample = findCorruptedEncodingText(parsed);
      if (corruptedSample) {
        throw new Error(`Texto corrompido detectado no CSV: "${corruptedSample.slice(0, 120)}". Use o arquivo original e exporte novamente como CSV UTF-8.`);
      }
      setCsvData(parsed);
      setCsvFileName(file.name);
      setPhoneColumn('');
      setVarMappings({});
      setNameOnlyVars({});
      toast.success(`Arquivo carregado: ${parsed.rows.length} registros, ${parsed.headers.length} colunas (${parsed.headers.join(', ')})`);
      if (encoding === 'windows-1252') {
        toast.info('CSV lido como Windows-1252 (padrão Excel BR) — acentos preservados.', { duration: 5000 });
      }
    } catch (err: any) {
      toast.error(err.message || 'Erro ao processar o CSV', { duration: 8000 });
      setCsvData(null);
      setCsvFileName('');
    }
  };

  const handleExclusionUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
    if (!['.csv', '.txt', '.xlsx', '.xls'].includes(ext)) {
      toast.error(`Formato inválido: "${ext}". Aceitos: .csv, .txt, .xlsx`, { duration: 6000 });
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('Arquivo de exclusão muito grande (máx 10MB).', { duration: 6000 });
      return;
    }
    if (file.size === 0) {
      toast.error('Arquivo de exclusão vazio.', { duration: 6000 });
      return;
    }

    let result;
    try {
      result = await parseExclusionFile(file);
    } catch (err: any) {
      toast.error(`Erro ao ler arquivo de exclusão: ${err?.message || err}`, { duration: 8000 });
      return;
    }

    if (result.phones.size === 0) {
      toast.error('Nenhum número válido encontrado na base de exclusão (mín. 12 dígitos com DDD).', { duration: 8000 });
      return;
    }

    setCustomExclusions((prev) => {
      const others = prev.filter((x) => x.fileName !== file.name);
      return [
        ...others,
        {
          fileName: file.name,
          phones: result.phones,
          diagnostics: {
            totalRows: result.totalRows,
            invalidRows: result.invalidRows,
            columnHits: result.columnHits,
            sample: result.sample,
            encoding: result.encoding,
            sheetName: result.sheetName,
          },
        },
      ];
    });
    toast.success(
      `Base de exclusão carregada: ${result.phones.size} número(s) únicos${result.invalidRows > 0 ? ` (${result.invalidRows} linha(s) sem telefone)` : ''}.`,
      { duration: 6000 }
    );
    if (result.encoding === 'windows-1252') {
      toast.info('Arquivo lido como Windows-1252 (padrão Excel BR).', { duration: 5000 });
    }
  };

  const removeCustomExclusion = (fileName: string) => {
    setCustomExclusions((prev) => prev.filter((x) => x.fileName !== fileName));
  };

  const getPhoneEntries = useCallback((): { phone: string; rowIndex: number }[] => {
    if (!csvData || !phoneColumn) return [];
    const entries: { phone: string; rowIndex: number }[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < csvData.rows.length; i++) {
      const formatted = formatPhone(csvData.rows[i][phoneColumn] || '');
      if (formatted.length >= 12) {
        if (keepDuplicates || !seen.has(formatted)) {
          seen.add(formatted);
          entries.push({ phone: formatted, rowIndex: i });
        }
      }
    }
    let filtered = entries;
    if (excludeDays > 0 && excludedPhones.size > 0) {
      filtered = filtered.filter((e) => !excludedPhones.has(e.phone));
    }
    if (customExclusions.length > 0) {
      // União de TODOS os arquivos de exclusão carregados
      const allCustom = new Set<string>();
      for (const ex of customExclusions) for (const p of ex.phones) allCustom.add(p);
      if (allCustom.size > 0) filtered = filtered.filter((e) => !allCustom.has(e.phone));
    }
    return filtered;
  }, [csvData, phoneColumn, excludeDays, excludedPhones, customExclusions, keepDuplicates]);

  const allPhonesCount = csvData && phoneColumn
    ? csvData.rows.map((row) => formatPhone(row[phoneColumn] || '')).filter((p) => p.length >= 12).length
    : 0;

  // Same payload-building logic used by startDispatch, exposed for scheduling
  const buildAllPayloads = useCallback((): { to: string; payload: any }[] => {
    if (!csvData || !selectedTemplate) return [];
    const entries = getPhoneEntries();
    const out: { to: string; payload: any }[] = [];
    for (const entry of entries) {
      const row = csvData.rows[entry.rowIndex];
      const resolvedVars = templateAnalysis
        ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
            const col = varMappings[vi];
            const raw = col ? (row[col] || '') : '';
            return nameOnlyVars[vi] ? firstName(raw) : raw;
          })
        : [];
      const buttonPayloads = templateAnalysis?.buttons
        .filter((b) => b.type === 'QUICK_REPLY')
        .map((b, idx) => ({ index: idx, payload: b.text })) || [];
      const payload = buildPayload({
        templateName: selectedTemplate.name,
        language: selectedTemplate.language || 'pt_BR',
        to: entry.phone,
        imageUrl: templateAnalysis?.hasImage ? imageUrl || undefined : undefined,
        bodyVariables: resolvedVars.length > 0 ? resolvedVars : undefined,
        buttons: buttonPayloads.length > 0 ? buttonPayloads : undefined,
      });
      out.push({ to: entry.phone, payload });
    }
    return out;
  }, [csvData, selectedTemplate, templateAnalysis, varMappings, nameOnlyVars, imageUrl, getPhoneEntries]);

  const startDispatch = async (splitPlan?: SplitPart[]) => {
    if (dispatchingRef.current) {
      toast.warning('Disparo já em andamento — aguarde.', { duration: 4000 });
      return;
    }
    dispatchingRef.current = true;
    try {
    // Detailed validation with specific error messages
    if (!campaignName.trim()) {
      toast.error('Dê um nome para a campanha antes de disparar.', { duration: 5000 });
      return;
    }
    if (!curso.trim()) {
      toast.error('Informe a sigla do curso antes de disparar.', { duration: 5000 });
      return;
    }
    if (!selectedConsultant) {
      toast.error('Selecione um consultor antes de disparar.', { duration: 5000 });
      return;
    }
    if (!selectedConsultant.idTelefoneMeta) {
      toast.error(`O consultor "${selectedConsultant.nome}" não tem ID do telefone Meta configurado. Verifique a planilha.`, { duration: 6000 });
      return;
    }
    if (!selectedConsultant.siglaConta) {
      toast.error(`O consultor "${selectedConsultant.nome}" não tem conta BM (sigla) configurada. Verifique a planilha.`, { duration: 6000 });
      return;
    }
    if (!selectedTemplate) {
      toast.error('Selecione um template antes de disparar.', { duration: 5000 });
      return;
    }
    if (templateAnalysis?.hasImage && !imageUrl) {
      toast.error('Este template requer uma imagem no cabeçalho. Cole um link ou faça upload de uma imagem.', { duration: 6000 });
      return;
    }
    if (imageUrl && !imageUrl.startsWith('http')) {
      toast.error(`URL da imagem inválida: "${imageUrl}". O link deve começar com http:// ou https://`, { duration: 6000 });
      return;
    }
    if (!csvData) {
      toast.error('Faça upload de um arquivo CSV com os contatos antes de disparar.', { duration: 5000 });
      return;
    }
    if (!phoneColumn) {
      toast.error('Selecione qual coluna do CSV contém os números de telefone.', { duration: 5000 });
      return;
    }
    if (templateAnalysis && templateAnalysis.bodyVariableCount > 0) {
      const missing = Array.from({ length: templateAnalysis.bodyVariableCount })
        .map((_, i) => i)
        .filter((i) => !varMappings[i]);
      if (missing.length > 0) {
        toast.error(`Faltam ${missing.length} campo(s) personalizável(is) sem coluna associada: campo(s) ${missing.map(i => i + 1).join(', ')}. Associe cada campo a uma coluna do CSV.`, { duration: 8000 });
        return;
      }
    }

    let phoneEntries = getPhoneEntries();
    if (phoneEntries.length === 0) {
      toast.error('Nenhum número de telefone válido encontrado na coluna selecionada. Verifique se a coluna está correta e se os números têm pelo menos 12 dígitos (com DDD).', { duration: 8000 });
      return;
    }

    // Warn about invalid + duplicated numbers (dedup já foi aplicado em getPhoneEntries)
    const totalRows = csvData.rows.length;
    const validUniqueCount = phoneEntries.length;
    // Recalcula quantos eram válidos antes da dedup pra mostrar quantos duplicados foram removidos
    const validRaw = csvData.rows
      .map((r) => formatPhone(r[phoneColumn] || ''))
      .filter((p) => p.length >= 12);
    const duplicatesRemoved = validRaw.length - new Set(validRaw).size;
    const invalidCount = totalRows - validRaw.length;
    if (invalidCount > 0) {
      toast.warning(`${invalidCount} de ${totalRows} números foram ignorados por serem inválidos (menos de 12 dígitos).`, { duration: 6000 });
    }
    if (duplicatesRemoved > 0) {
      toast.warning(`⚠️ ${duplicatesRemoved} número(s) duplicado(s) na base foram removidos. Serão enviados ${validUniqueCount} disparos únicos.`, { duration: 8000 });
    }

    // VARIÁVEL VAZIA: variável mapeada mas com célula vazia → Meta rejeita com (#131008).
    // Foi o que queimou ~1.200 envios de utilidade. Bloqueamos ANTES de disparar.
    if (templateAnalysis && templateAnalysis.bodyVariableCount > 0) {
      const emptyPerVar: number[] = Array.from({ length: templateAnalysis.bodyVariableCount }, () => 0);
      const incompleteRowIdx = new Set<number>();
      for (const entry of phoneEntries) {
        const row = csvData.rows[entry.rowIndex];
        for (let vi = 0; vi < templateAnalysis.bodyVariableCount; vi++) {
          const col = varMappings[vi];
          const raw = col ? (row[col] || '') : '';
          const resolved = nameOnlyVars[vi] ? firstName(raw) : raw;
          if (!resolved || !resolved.trim()) {
            emptyPerVar[vi]++;
            incompleteRowIdx.add(entry.rowIndex);
          }
        }
      }
      const varsComProblema = emptyPerVar
        .map((qtd, vi) => ({ vi, qtd }))
        .filter((v) => v.qtd > 0);
      if (varsComProblema.length > 0) {
        const completos = phoneEntries.length - incompleteRowIdx.size;
        const detalhe = varsComProblema
          .map((v) => `• Variável {{${v.vi + 1}}}: ${v.qtd} contato(s) sem valor`)
          .join('\n');
        if (completos === 0) {
          toast.error(
            `Todos os contatos têm campo de template vazio — a Meta rejeitaria 100% dos envios (erro #131008).\n\n${detalhe}\n\nCorrija a planilha ou o mapeamento das variáveis antes de disparar.`,
            { duration: 12000 }
          );
          return;
        }
        const ok = window.confirm(
          `⚠️ Variável de template vazia em alguns contatos — a Meta rejeita esses envios (erro #131008).\n\n${detalhe}\n\nDisparar apenas os ${completos} contato(s) completo(s)? Cancele para corrigir a planilha.`
        );
        if (!ok) {
          toast.info('Disparo cancelado. Preencha os campos vazios e tente de novo.');
          return;
        }
        phoneEntries = phoneEntries.filter((entry) => !incompleteRowIdx.has(entry.rowIndex));
        toast.warning(`Seguindo só com ${phoneEntries.length} contato(s) completo(s).`, { duration: 6000 });
      }
    }

    // ANTI-DUPLICADO: verifica campanha idêntica criada nos últimos 5 minutos
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: similarCampaigns } = await supabase
      .from('campaigns')
      .select('id, nome, created_at')
      .eq('criado_por', user!.id)
      .eq('phone_id_meta', selectedConsultant.idTelefoneMeta)
      .eq('template_nome', selectedTemplate.name)
      .eq('total_disparos', phoneEntries.length)
      .gte('created_at', fiveMinAgo)
      .limit(1);
    if (similarCampaigns && similarCampaigns.length > 0) {
      const sim = similarCampaigns[0];
      const minsAgo = Math.max(1, Math.round((Date.now() - new Date(sim.created_at).getTime()) / 60000));
      const ok = window.confirm(
        `⚠️ Campanha idêntica criada há ${minsAgo} min ("${sim.nome}" — mesmo número, template e total de ${phoneEntries.length}).\n\nDisparar mesmo assim? Cancele se foi clique acidental.`
      );
      if (!ok) {
        toast.info('Disparo cancelado para evitar duplicação.');
        return;
      }
    }

    // CONFIRMAÇÃO FINAL com contagem de 15s — última chance de cancelar antes do N8N
    const confirmed = await askConfirmation({
      campanha: campaignName.trim(),
      operador: profile?.nome || 'Operador',
      consultor: selectedConsultant.nome,
      consultorTelefone: selectedConsultant.telefone || '—',
      bm: selectedConsultant.siglaConta,
      curso: curso.trim(),
      template: selectedTemplate.name,
      tipo,
      arquivo: csvFileName,
      totalContatos: phoneEntries.length,
      modo: webhookMode,
      custoEstimado: phoneEntries.length * getCostPerMessage(tipo),
    });
    if (!confirmed) {
      toast.info('Disparo cancelado pelo operador.');
      return;
    }

    // Janela de 15s para cancelar — última chance antes de qualquer escrita/N8N
    const proceed = await awaitCancelWindow();
    if (!proceed) {
      toast.info('Disparo cancelado durante a janela de 15s.');
      return;
    }

    // ===== Divisão manual em partes (opcional, escolhida pelo operador) =====
    if (splitPlan && splitPlan.length > 1) {
      const buttonPayloadsSplit = templateAnalysis?.buttons
        .filter((b) => b.type === 'QUICK_REPLY')
        .map((b, idx) => ({ index: idx, payload: b.text })) || [];
      const buildFor = (entry: { phone: string; rowIndex: number }) => {
        const row = csvData!.rows[entry.rowIndex];
        const resolvedVars = templateAnalysis
          ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
              const col = varMappings[vi];
              const raw = col ? (row[col] || '') : '';
              return nameOnlyVars[vi] ? firstName(raw) : raw;
            })
          : [];
        return buildPayload({
          templateName: selectedTemplate.name,
          language: selectedTemplate.language || 'pt_BR',
          to: entry.phone,
          imageUrl: templateAnalysis?.hasImage ? imageUrl || undefined : undefined,
          bodyVariables: resolvedVars.length > 0 ? resolvedVars : undefined,
          buttons: buttonPayloadsSplit.length > 0 ? buttonPayloadsSplit : undefined,
        });
      };

      const entryChunks = buildSplitChunks(phoneEntries, splitPlan);
      const costPerMsgSplit = getCostPerMessage(tipo);
      const baseNameSplit = campaignName.trim();

      const scheduledRows = splitPlan
        .map((part, idx) => ({ part, idx, entries: entryChunks[idx] }))
        .filter(({ part, entries }) => !part.sendNow && entries.length > 0)
        .map(({ part, idx, entries }) => {
          const payloads = entries.map(buildFor);
          return {
            nome: `${baseNameSplit} (parte ${idx + 1}/${splitPlan.length})`,
            curso: curso.trim(),
            tipo,
            consultor_nome: selectedConsultant.nome,
            consultor_telefone: selectedConsultant.telefone,
            bm_sigla: selectedConsultant.siglaConta,
            phone_id_meta: selectedConsultant.idTelefoneMeta,
            equipe_consultor: selectedConsultant.equipe || null,
            template_nome: selectedTemplate.name,
            nome_arquivo: csvFileName || null,
            payloads: payloads as any,
            total_disparos: payloads.length,
            expected_cost: payloads.length * costPerMsgSplit,
            webhook_mode: webhookMode,
            scheduled_at: new Date(part.at as string).toISOString(),
            status: 'pending',
            criado_por: user!.id,
          };
        });

      const corruptedSplit = findCorruptedEncodingText(scheduledRows.flatMap((r) => r.payloads as any[]));
      if (corruptedSplit) {
        toast.error(`Texto corrompido detectado: "${corruptedSplit.slice(0, 120)}". Recarregue o CSV original exportado como CSV UTF-8 antes de disparar.`, { duration: 10000 });
        return;
      }

      if (scheduledRows.length > 0) {
        const { error: splitErr } = await supabase.from('scheduled_dispatches').insert(scheduledRows as any);
        if (splitErr) {
          toast.error(`Erro ao agendar as partes: ${splitErr.message}`, { duration: 8000 });
          return;
        }
      }

      const nowPartIdx = splitPlan.findIndex((p) => p.sendNow);
      if (nowPartIdx === -1) {
        toast.success(
          `✅ Base dividida em ${splitPlan.length} partes agendadas. Acompanhe em Agendamentos.`,
          { duration: 12000 }
        );
        setPostDispatchModal({ kind: 'success', count: phoneEntries.length });
        return;
      }

      toast.info(
        `${scheduledRows.length} parte(s) agendada(s). Enviando agora a parte ${nowPartIdx + 1} (${entryChunks[nowPartIdx].length} contatos)...`,
        { duration: 8000 }
      );
      phoneEntries = entryChunks[nowPartIdx];
    }


    const LARGE_BATCH_THRESHOLD = 2000;
    const BATCH_SIZE = 1000;
    const BATCH_DELAY_SECONDS = 90;
    if (phoneEntries.length >= LARGE_BATCH_THRESHOLD) {
      toast.info(`Base grande (${phoneEntries.length}) — preparando lotes...`);
      const buttonPayloadsBase = templateAnalysis?.buttons
        .filter((b) => b.type === 'QUICK_REPLY')
        .map((b, idx) => ({ index: idx, payload: b.text })) || [];
      const allPayloads = phoneEntries.map((entry) => {
        const row = csvData.rows[entry.rowIndex];
        const resolvedVars = templateAnalysis
          ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
              const col = varMappings[vi];
              const raw = col ? (row[col] || '') : '';
              return nameOnlyVars[vi] ? firstName(raw) : raw;
            })
          : [];
        return buildPayload({
          templateName: selectedTemplate.name,
          language: selectedTemplate.language || 'pt_BR',
          to: entry.phone,
          imageUrl: templateAnalysis?.hasImage ? imageUrl || undefined : undefined,
          bodyVariables: resolvedVars.length > 0 ? resolvedVars : undefined,
          buttons: buttonPayloadsBase.length > 0 ? buttonPayloadsBase : undefined,
        });
      });

      const corruptedSample = findCorruptedEncodingText(allPayloads);
      if (corruptedSample) {
        toast.error(`Texto corrompido detectado: "${corruptedSample.slice(0, 120)}". Recarregue o CSV original exportado como CSV UTF-8 antes de disparar.`, { duration: 10000 });
        return;
      }

      const chunks: any[][] = [];
      for (let i = 0; i < allPayloads.length; i += BATCH_SIZE) {
        chunks.push(allPayloads.slice(i, i + BATCH_SIZE));
      }
      const costPerMsg = getCostPerMessage(tipo);
      const baseName = campaignName.trim();
      const now = Date.now();
      const rowsToInsert = chunks.map((chunk, idx) => ({
        nome: `${baseName} (lote ${idx + 1}/${chunks.length})`,
        curso: curso.trim(),
        tipo,
        consultor_nome: selectedConsultant.nome,
        consultor_telefone: selectedConsultant.telefone,
        bm_sigla: selectedConsultant.siglaConta,
        phone_id_meta: selectedConsultant.idTelefoneMeta,
        equipe_consultor: selectedConsultant.equipe || null,
        template_nome: selectedTemplate.name,
        nome_arquivo: csvFileName || null,
        payloads: chunk as any,
        total_disparos: chunk.length,
        expected_cost: chunk.length * costPerMsg,
        webhook_mode: webhookMode,
        scheduled_at: new Date(now + idx * BATCH_DELAY_SECONDS * 1000).toISOString(),
        status: 'pending',
        criado_por: user!.id,
      }));
      const { error: schedErr } = await supabase.from('scheduled_dispatches').insert(rowsToInsert as any);
      if (schedErr) {
        toast.error(`Erro ao agendar lotes: ${schedErr.message}`, { duration: 8000 });
        return;
      }
      toast.success(
        `✅ Base dividida em ${chunks.length} lotes de até ${BATCH_SIZE} (${BATCH_DELAY_SECONDS}s entre cada). Acompanhe na aba Acompanhamento.`,
        { duration: 12000 }
      );
      setPostDispatchModal({ kind: 'success', count: phoneEntries.length });
      return;
    }

    const { data: campaign, error: campErr } = await supabase
      .from('campaigns')
      .insert({
        nome: campaignName.trim(),
        curso: curso.trim(),
        tipo,
        consultor_nome: selectedConsultant.nome,
        consultor_telefone: selectedConsultant.telefone,
        bm_sigla: selectedConsultant.siglaConta,
        template_nome: selectedTemplate.name,
        total_disparos: phoneEntries.length,
        criado_por: user!.id,
        status: 'running',
        phone_id_meta: selectedConsultant.idTelefoneMeta,
        equipe_consultor: selectedConsultant.equipe || null,
        nome_arquivo: csvFileName || null,
      } as any)
      .select()
      .single();

    if (campErr || !campaign) {
      toast.error(`Erro ao criar campanha no banco de dados: ${campErr?.message || 'Resposta vazia'}. Verifique se você está autenticado.`, { duration: 8000 });
      return;
    }

    setDispatchStatus('running');
    campaignIdRef.current = campaign.id;
    setResults([]);
    setSuccessCount(0);
    setErrorCount(0);
    setCurrentIndex(0);
    allResultsRef.current = [];
    pauseRef.current = false;
    abortRef.current = false;

    // Build all payloads upfront
    toast.info(`Preparando ${phoneEntries.length} mensagens...`);
    const allPayloads: { to: string; payload: any }[] = [];
    
    for (const entry of phoneEntries) {
      const row = csvData.rows[entry.rowIndex];

      const resolvedVars = templateAnalysis
        ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
            const col = varMappings[vi];
            const raw = col ? (row[col] || '') : '';
            return nameOnlyVars[vi] ? firstName(raw) : raw;
          })
        : [];

      const buttonPayloads = templateAnalysis?.buttons
        .filter((b) => b.type === 'QUICK_REPLY')
        .map((b, idx) => ({ index: idx, payload: b.text })) || [];

      const payload = buildPayload({
        templateName: selectedTemplate.name,
        language: selectedTemplate.language || 'pt_BR',
        to: entry.phone,
        imageUrl: templateAnalysis?.hasImage ? imageUrl || undefined : undefined,
        bodyVariables: resolvedVars.length > 0 ? resolvedVars : undefined,
        buttons: buttonPayloads.length > 0 ? buttonPayloads : undefined,
      });

      allPayloads.push({ to: entry.phone, payload });
    }

    const corruptedSample = findCorruptedEncodingText(allPayloads);
    if (corruptedSample) {
      toast.error(`Texto corrompido detectado: "${corruptedSample.slice(0, 120)}". Recarregue o CSV original exportado como CSV UTF-8 antes de disparar.`, { duration: 10000 });
      return;
    }

    // FIRST: Save all logs and exclusions BEFORE calling send-dispatch
    // This ensures payloads are persisted even if the batch call fails
    toast.info(`Salvando ${allPayloads.length} registros...`);
    for (let i = 0; i < allPayloads.length; i += 50) {
      const batch = allPayloads.slice(i, i + 50);
      await supabase.from('dispatch_logs').insert(
        batch.map(p => ({
          campaign_id: campaign.id,
          telefone_destino: p.to,
          status: 'pending',
          payload: p.payload as any,
        }))
      );
      await supabase.from('dispatch_exclusions').insert(
        batch.map(p => ({
          telefone: p.to,
          campaign_id: campaign.id,
        }))
      );
    }

    // NOW send all payloads to the edge function → N8N
    try {
      const payloadsToSend = allPayloads.map(p => p.payload);

      toast.info(
        webhookMode === 'teste'
          ? `🟡 MODO TESTE: enviando ${payloadsToSend.length} mensagens para webhook de TESTE`
          : `Enviando ${payloadsToSend.length} mensagens para processamento...`
      );
      
      try {
        await invokeSendDispatchKeepalive({
          phoneId: selectedConsultant.idTelefoneMeta,
          bmSigla: selectedConsultant.siglaConta,
          webhookMode,
          campaignId: campaign.id,
          payloads: payloadsToSend,
        });
      } catch (e: any) {
        throw new Error(e?.message || 'Erro ao enviar lote');
      }

      // Update campaign to processing
      await supabase.from('campaigns').update({ 
        status: 'processing',
        sucessos: 0,
        erros: 0,
      } as any).eq('id', campaign.id);

      setDispatchStatus('done');
      // Modo teste: N8N só executa 1 disparo (não loopa). Modo produção: loopa todos.
      const realDispatchCount = webhookMode === 'teste' ? 1 : payloadsToSend.length;
      setSuccessCount(realDispatchCount);
      setCurrentIndex(realDispatchCount);
      allResultsRef.current = allPayloads
        .slice(0, realDispatchCount)
        .map((p) => ({ phone: p.to, status: 'success' as const }));
      setResults(allResultsRef.current.slice(-6));

      if (webhookMode === 'teste') {
        toast.success(
          `🟡 MODO TESTE: array de ${payloadsToSend.length} payloads enviado, mas o N8N só vai disparar 1 mensagem (sem loop). Acompanhe o resultado em Acompanhamento.`,
          { duration: 12000 }
        );
      } else {
        toast.success(
          `✅ ${payloadsToSend.length} mensagens enfileiradas no N8N (PRODUÇÃO). Acompanhe o resultado real em Acompanhamento.`,
          { duration: 10000 }
        );
      }
      setPostDispatchModal({
        kind: webhookMode === 'teste' ? 'test' : 'success',
        count: realDispatchCount,
      });
    } catch (err: any) {
      // Batch failed but logs are already saved - retry will work
      const errMsg = err.message || 'Erro desconhecido';
      toast.error(`❌ Falha ao enviar lote: ${errMsg}. Os dados foram salvos — use "Reenviar Tudo" no Acompanhamento.`, { duration: 10000 });

      await supabase.from('campaigns').update({ 
        status: 'error', 
        erros: allPayloads.length,
      } as any).eq('id', campaign.id);

      setDispatchStatus('done');
      setErrorCount(allPayloads.length);
      allResultsRef.current = allPayloads.map(p => ({ phone: p.to, status: 'error' as const, error: errMsg }));
      setResults(allResultsRef.current.slice(-6));
      setPostDispatchModal({ kind: 'error', count: allPayloads.length, msg: errMsg });
    }
    } finally {
      dispatchingRef.current = false;
    }
  };

  const retryDispatch = async (mode: 'errors' | 'all') => {
    if (dispatchingRef.current) {
      toast.warning('Disparo já em andamento — aguarde.', { duration: 4000 });
      return;
    }
    dispatchingRef.current = true;
    try {
    if (!selectedConsultant || !selectedTemplate || !csvData || !phoneColumn) {
      toast.error('Dados da campanha não disponíveis para reenvio');
      return;
    }

    const phonesToRetry = mode === 'errors'
      ? allResultsRef.current.filter((r) => r.status === 'error').map((r) => r.phone)
      : allResultsRef.current.map((r) => r.phone);

    if (phonesToRetry.length === 0) {
      toast.error('Nenhum número para reenviar');
      return;
    }

    // Create new campaign for retry
    const { data: campaign, error: campErr } = await supabase
      .from('campaigns')
      .insert({
        nome: `[Reenvio] ${campaignName.trim() || selectedTemplate.name}`,
        consultor_nome: selectedConsultant.nome,
        consultor_telefone: selectedConsultant.telefone,
        bm_sigla: selectedConsultant.siglaConta,
        template_nome: selectedTemplate.name,
        total_disparos: phonesToRetry.length,
        criado_por: user!.id,
        status: 'running',
        phone_id_meta: selectedConsultant.idTelefoneMeta,
        equipe_consultor: selectedConsultant.equipe || null,
        tipo,
        nome_arquivo: csvFileName || null,
      } as any)
      .select()
      .single();

    if (campErr || !campaign) {
      toast.error('Erro ao criar campanha de reenvio');
      return;
    }

    setDispatchStatus('running');
    setResults([]);
    setSuccessCount(0);
    setErrorCount(0);
    setCurrentIndex(0);
    allResultsRef.current = [];

    // Build all payloads
    const allPayloads: { to: string; payload: any }[] = [];
    for (const phone of phonesToRetry) {
      const rowIndex = csvData.rows.findIndex((row) => formatPhone(row[phoneColumn] || '') === phone);
      const row = rowIndex >= 0 ? csvData.rows[rowIndex] : {};

      const resolvedVars = templateAnalysis
        ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
            const col = varMappings[vi];
            const raw = col ? (row[col] || '') : '';
            return nameOnlyVars[vi] ? firstName(raw) : raw;
          })
        : [];

      const buttonPayloads = templateAnalysis?.buttons
        .filter((b) => b.type === 'QUICK_REPLY')
        .map((b, idx) => ({ index: idx, payload: b.text })) || [];

      const payload = buildPayload({
        templateName: selectedTemplate.name,
        language: selectedTemplate.language || 'pt_BR',
        to: phone,
        imageUrl: templateAnalysis?.hasImage ? imageUrl || undefined : undefined,
        bodyVariables: resolvedVars.length > 0 ? resolvedVars : undefined,
        buttons: buttonPayloads.length > 0 ? buttonPayloads : undefined,
      });

      allPayloads.push({ to: phone, payload });
    }

    const corruptedSample = findCorruptedEncodingText(allPayloads);
    if (corruptedSample) {
      toast.error(`Texto corrompido detectado no reenvio: "${corruptedSample.slice(0, 120)}". Recarregue o CSV original exportado como CSV UTF-8 antes de reenviar.`, { duration: 10000 });
      return;
    }

    // FIRST: Save logs before sending
    for (let i = 0; i < allPayloads.length; i += 50) {
      const batch = allPayloads.slice(i, i + 50);
      await supabase.from('dispatch_logs').insert(
        batch.map(p => ({
          campaign_id: campaign.id,
          telefone_destino: p.to,
          status: 'pending',
          payload: p.payload as any,
        }))
      );
    }

    // Send batch
    try {
      toast.info(`Enviando ${allPayloads.length} mensagens para reprocessamento...`);

      try {
        await invokeSendDispatchKeepalive({
          phoneId: selectedConsultant.idTelefoneMeta,
          bmSigla: selectedConsultant.siglaConta,
          webhookMode,
          campaignId: campaign.id,
          payloads: allPayloads.map(p => p.payload),
        });
      } catch (e: any) {
        throw new Error(e?.message || 'Erro ao enviar lote');
      }

      await supabase.from('campaigns').update({ status: 'processing' } as any).eq('id', campaign.id);

      setDispatchStatus('done');
      setSuccessCount(allPayloads.length);
      setCurrentIndex(allPayloads.length);
      allResultsRef.current = allPayloads.map(p => ({ phone: p.to, status: 'success' as const }));
      setResults(allResultsRef.current.slice(-6));
      toast.success(`✅ ${allPayloads.length} mensagens enviadas para reprocessamento!`, { duration: 8000 });
    } catch (err: any) {
      toast.error(`❌ Falha no reenvio: ${err.message}. Dados salvos — use "Reenviar Tudo" no Acompanhamento.`, { duration: 8000 });
      await supabase.from('campaigns').update({ status: 'error' } as any).eq('id', campaign.id);
      setDispatchStatus('done');
    }
    } finally {
      dispatchingRef.current = false;
    }
  };

  const phoneEntries = getPhoneEntries();
  const phones = phoneEntries.map(e => e.phone);
  const progress = phones.length > 0 ? (currentIndex / phones.length) * 100 : 0;

  // Build preview text
  const getPreviewText = (rowIndex: number) => {
    if (!templateAnalysis?.bodyText || !csvData) return null;
    const row = csvData.rows[rowIndex];
    if (!row) return null;
    const values = Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
      const col = varMappings[vi];
      if (!col) return `[variável ${vi + 1}]`;
      const raw = row[col] || `[variável ${vi + 1}]`;
      return nameOnlyVars[vi] ? firstName(raw) : raw;
    });
    return previewBodyText(templateAnalysis.bodyText, values);
  };

  // Sample variables resolved with first row (used by test send)
  const sampleVariables = templateAnalysis && csvData?.rows[0]
    ? Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, vi) => {
        const col = varMappings[vi];
        const raw = col ? (csvData.rows[0][col] || '') : '';
        return nameOnlyVars[vi] ? firstName(raw) : raw;
      })
    : [];

  // Stepper steps
  const stepperSteps = [
    { label: 'Nome', done: !!campaignName.trim() && !!curso.trim(), active: !campaignName.trim() || !curso.trim() },
    { label: 'Consultor', done: !!selectedConsultant, active: !!campaignName.trim() && !selectedConsultant },
    { label: 'Template', done: !!selectedTemplate, active: !!selectedConsultant && !selectedTemplate },
    { label: 'Lista', done: !!csvData && !!phoneColumn && phones.length > 0, active: !!selectedTemplate && (!csvData || !phoneColumn) },
    { label: 'Disparo', done: dispatchStatus === 'done', active: !!csvData && !!phoneColumn && phones.length > 0 && dispatchStatus !== 'done' },
  ];

  return (
    <div className="p-6 space-y-6 max-w-5xl">
      <DispatchStepper steps={stepperSteps} />

      <div>
        <h1 className="text-2xl font-bold">Campanhas</h1>
        <p className="text-muted-foreground">Configure e dispare mensagens via WhatsApp</p>
      </div>


      {/* Step 1: Campaign Name */}
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <Type className="h-5 w-5 text-primary" />
            1. Nome da Campanha
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <label className="text-sm text-muted-foreground mb-1 block">Nome</label>
            <Input
              placeholder="Ex: Black Friday - Leads Quentes"
              value={campaignName}
              onChange={(e) => setCampaignName(e.target.value)}
              maxLength={100}
            />
          </div>
          <div>
            <label className="text-sm text-muted-foreground mb-1 block">Sigla do Curso</label>
            <Input
              placeholder="Ex: ADM, DIR, ENG..."
              value={curso}
              onChange={(e) => setCurso(e.target.value.toUpperCase())}
              maxLength={20}
            />
          </div>
          <div>
            <label className="text-sm text-muted-foreground mb-1 block">Tipo de Mensagem</label>
            <div className="flex items-center gap-2 h-9 px-3 rounded-md border border-input bg-muted/30 text-sm">
              {selectedTemplate ? (
                <>
                  <Badge variant="outline" className={cn(
                    'text-xs',
                    tipo === 'utilidade'
                      ? 'bg-purple-100 text-purple-800 border-purple-300'
                      : 'bg-sky-100 text-sky-800 border-sky-300'
                  )}>
                    {tipo === 'utilidade' ? '🔧 Utilidade' : '📢 Marketing'}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    Detectado automaticamente do template ({tipo === 'utilidade' ? 'R$ 0,04' : 'R$ 0,40'}/msg)
                  </span>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">
                  Selecione um template para detectar o tipo automaticamente
                </span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Step 2: Consultant */}
      <Card>
        <CardHeader>
          <CardTitle className="text-lg flex items-center gap-2">
            <Phone className="h-5 w-5 text-primary" />
            2. Selecionar Consultor
          </CardTitle>
        </CardHeader>
        <CardContent>
          <ConsultantCombobox
            consultants={consultants}
            value={selectedConsultant}
            onSelect={handleSelectConsultant}
            placeholder="Escolha um consultor (digite para buscar)..."
          />
        </CardContent>
      </Card>

      {/* Step 3: Template */}
      {selectedConsultant && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Send className="h-5 w-5 text-primary" />
              3. Selecionar Template
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <TemplateCombobox
              templates={templates}
              value={selectedTemplate?.name}
              onSelect={handleSelectTemplate}
              loading={loadingTemplates}
              placeholder="Escolha um template..."
            />

            {/* Auto-detected template info */}
            {templateAnalysis && (
              <div className="rounded-lg border bg-muted/50 p-4 space-y-2">
                <p className="text-sm font-medium">Detalhes do template detectados automaticamente:</p>
                <div className="flex flex-wrap gap-2">
                  {templateAnalysis.hasImage && (
                    <Badge variant="outline" className="gap-1"><Image className="h-3 w-3" /> Imagem no cabeçalho</Badge>
                  )}
                  {templateAnalysis.bodyVariableCount > 0 && (
                    <Badge variant="outline" className="gap-1"><Type className="h-3 w-3" /> {templateAnalysis.bodyVariableCount} campo(s) personalizável(is)</Badge>
                  )}
                  {templateAnalysis.bodyVariableCount === 0 && (
                    <Badge variant="outline" className="gap-1"><Type className="h-3 w-3" /> Sem campos personalizáveis</Badge>
                  )}
                  {templateAnalysis.buttons.length > 0 && (
                    <Badge variant="outline" className="gap-1"><MousePointerClick className="h-3 w-3" /> {templateAnalysis.buttons.length} botão(ões)</Badge>
                  )}
                </div>
                {templateAnalysis.bodyText && (
                  <div className="mt-2 text-sm text-muted-foreground bg-background rounded p-3 border">
                    <p className="font-medium text-foreground text-xs mb-1">Texto do template:</p>
                    {templateAnalysis.bodyText}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Step 3: Image URL (only if template has image) */}
      {templateAnalysis?.hasImage && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Image className="h-5 w-5 text-primary" />
              4. Imagem do Cabeçalho
            </CardTitle>
            <CardDescription>Este template requer uma imagem. Cole o link abaixo.</CardDescription>
          </CardHeader>
      <CardContent className="space-y-3">
            <div className="flex items-center gap-2">
              <Input
                placeholder="https://link-da-imagem.com/imagem.jpg"
                value={imageUrl}
                onChange={(e) => setImageUrl(e.target.value)}
                className="flex-1"
              />
              <span className="text-sm text-muted-foreground">ou</span>
              <div className="relative">
                <Button variant="outline" size="sm" className="gap-2" asChild>
                  <label className="cursor-pointer">
                    <Upload className="h-3.5 w-3.5" /> Upload
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        const ext = file.name.split('.').pop() || 'jpg';
                        const path = `${Date.now()}.${ext}`;
                        toast.info('Fazendo upload...');
                        const { data, error } = await supabase.storage
                          .from('campaign-images')
                          .upload(path, file, { upsert: true });
                        if (error) {
                          toast.error('Erro no upload: ' + error.message);
                          return;
                        }
                        const { data: urlData } = supabase.storage
                          .from('campaign-images')
                          .getPublicUrl(data.path);
                        setImageUrl(urlData.publicUrl);
                        toast.success('Imagem enviada!');
                      }}
                    />
                  </label>
                </Button>
              </div>
            </div>
            {imageUrl && (
              <img src={imageUrl} alt="Preview" className="h-24 rounded-lg object-cover border" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; toast.error(`Não foi possível carregar a imagem. Verifique se o link está correto e acessível: ${imageUrl}`, { duration: 6000 }); }} />
            )}
          </CardContent>
        </Card>
      )}

      {/* Step 4: Upload CSV */}
      {selectedTemplate && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Upload className="h-5 w-5 text-primary" />
              {templateAnalysis?.hasImage ? '5' : '4'}. Subir Lista de Contatos (CSV)
            </CardTitle>
            <CardDescription>Suba um arquivo CSV (.csv ou .txt) separado por vírgula ou ponto e vírgula, com cabeçalho na primeira linha</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Input type="file" accept=".csv,.txt" onChange={handleFileUpload} />

            {csvData && (
              <>
                <div className="space-y-2">
                  <label className="text-sm font-medium">Qual coluna contém o telefone?</label>
                  <Select onValueChange={(col) => {
                    setPhoneColumn(col);
                    if (csvData) {
                      const invalids: { raw: string; row: number }[] = [];
                      const validFormatted: string[] = [];
                      csvData.rows.forEach((r, idx) => {
                        const raw = r[col] || '';
                        const p = formatPhone(raw);
                        if (p.length >= 12) validFormatted.push(p);
                        else invalids.push({ raw, row: idx });
                      });
                      const uniqueCount = new Set(validFormatted).size;
                      const dups = validFormatted.length - uniqueCount;
                      setInvalidEntries(invalids);

                      if (validFormatted.length === 0) {
                        toast.error(`A coluna "${col}" não contém nenhum número válido (mín. 12 dígitos com DDD).`, {
                          duration: 8000,
                          action: invalids.length > 0 ? { label: 'Ver inválidos', onClick: () => setShowInvalidDialog(true) } : undefined,
                        });
                      } else {
                        const summary = `Coluna "${col}": ${uniqueCount} únicos${dups > 0 ? ` · ${dups} duplicado(s)` : ''}${invalids.length > 0 ? ` · ${invalids.length} inválido(s)` : ''}`;
                        if (invalids.length > 0 || dups > 0) {
                          toast.warning(summary, {
                            duration: 7000,
                            action: invalids.length > 0 ? { label: 'Ver inválidos', onClick: () => setShowInvalidDialog(true) } : undefined,
                          });
                        } else {
                          toast.success(summary + ' ✓');
                        }
                      }
                    }
                  }} value={phoneColumn}>
                    <SelectTrigger>
                      <SelectValue placeholder="Selecione a coluna de telefone" />
                    </SelectTrigger>
                    <SelectContent>
                      {csvData.headers.map((h) => (
                        <SelectItem key={h} value={h}>{h}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Variable mappings - only if template has variables */}
                {templateAnalysis && templateAnalysis.bodyVariableCount > 0 && (
                  <div className="space-y-3 rounded-lg border p-4">
                    <p className="text-sm font-medium">Associe os campos personalizáveis às colunas do CSV:</p>
                    <p className="text-xs text-muted-foreground">
                      O template tem {templateAnalysis.bodyVariableCount} campo(s) que precisam ser preenchidos com dados da sua lista.
                    </p>
                    {Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, i) => {
                      // Extract label from body text
                      const bodyText = templateAnalysis.bodyText || '';
                      const placeholder = `{{${i + 1}}}`;
                      const idx = bodyText.indexOf(placeholder);
                      let contextHint = `Campo ${i + 1}`;
                      if (idx > 0) {
                        const before = bodyText.substring(Math.max(0, idx - 30), idx).trim();
                        if (before) contextHint = `...${before} [campo ${i + 1}]`;
                      }

                      const mappedCol = varMappings[i];
                      const looksLikeName = mappedCol ? NAME_COLUMN_REGEX.test(mappedCol) : false;
                      const nameOnly = nameOnlyVars[i] ?? looksLikeName;
                      // Preview do que vai pra Meta com a primeira linha
                      const sampleRaw = mappedCol && csvData.rows[0] ? (csvData.rows[0][mappedCol] || '') : '';
                      const sampleOut = nameOnly ? firstName(sampleRaw) : sampleRaw;

                      const suggestion = !mappedCol && csvData
                        ? suggestColumnForVariable(templateAnalysis.bodyText || '', i, csvData.headers)
                        : null;

                      return (
                        <div key={i} className="space-y-1.5">
                          <div className="flex items-center gap-3 flex-wrap">
                            <span className="text-sm text-muted-foreground min-w-[200px] truncate" title={contextHint}>
                              {contextHint}
                            </span>
                            <Select
                              onValueChange={(v) => {
                                setVarMappings((prev) => ({ ...prev, [i]: v }));
                                // Auto-marca "só primeiro nome" se a coluna parecer ser de nome
                                if (NAME_COLUMN_REGEX.test(v) && nameOnlyVars[i] === undefined) {
                                  setNameOnlyVars((prev) => ({ ...prev, [i]: true }));
                                }
                              }}
                              value={varMappings[i] || ''}
                            >
                              <SelectTrigger className="flex-1 min-w-[200px]">
                                <SelectValue placeholder="Selecione a coluna" />
                              </SelectTrigger>
                              <SelectContent>
                                {csvData.headers.map((h) => (
                                  <SelectItem key={h} value={h}>{h}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {suggestion && (
                              <button
                                type="button"
                                onClick={() => {
                                  setVarMappings((prev) => ({ ...prev, [i]: suggestion.column }));
                                  if (NAME_COLUMN_REGEX.test(suggestion.column) && nameOnlyVars[i] === undefined) {
                                    setNameOnlyVars((prev) => ({ ...prev, [i]: true }));
                                  }
                                  toast.success(`Sugestão aceita: ${suggestion.column}`);
                                }}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30 hover:bg-amber-500/25 transition-colors"
                                title={suggestion.reason}
                              >
                                <Sparkles className="h-3 w-3" />
                                Sugestão: <strong>{suggestion.column}</strong> (clique pra aceitar)
                              </button>
                            )}
                          </div>
                          {mappedCol && (
                            <div className="flex flex-wrap items-center gap-3 pl-[212px]">
                              <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 accent-primary cursor-pointer"
                                  checked={nameOnly}
                                  onChange={(e) => setNameOnlyVars((prev) => ({ ...prev, [i]: e.target.checked }))}
                                />
                                <span className="font-medium">📛 Usar só o primeiro nome</span>
                                <span
                                  className={`px-2 py-0.5 rounded-full text-xs font-semibold border ${
                                    nameOnly
                                      ? 'bg-green-500/15 text-green-600 border-green-500/30 dark:text-green-400'
                                      : 'bg-red-500/15 text-red-600 border-red-500/30 dark:text-red-400'
                                  }`}
                                >
                                  {nameOnly ? '● Ativado' : '○ Desativado'}
                                </span>
                              </label>
                              {sampleRaw && (
                                <span className="text-xs text-muted-foreground truncate" title={`"${sampleRaw}" → "${sampleOut}"`}>
                                  prévia: <span className="font-mono font-semibold text-foreground">"{sampleOut}"</span>
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {phoneColumn && (() => {
                  const validRaw = csvData.rows
                    .map((r) => formatPhone(r[phoneColumn] || ''))
                    .filter((p) => p.length >= 12);
                  const uniqueCount = new Set(validRaw).size;
                  const dups = validRaw.length - uniqueCount;
                  return (
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <Badge variant="secondary">{csvData.rows.length} registros</Badge>
                      <Badge variant="secondary" className="bg-primary/15 text-primary border-primary/30">
                        {phones.length} prontos para envio
                      </Badge>
                      {invalidEntries.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowInvalidDialog(true)}
                          className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium bg-destructive/15 text-destructive border border-destructive/30 hover:bg-destructive/25"
                        >
                          {invalidEntries.length} inválido(s) — ver lista
                        </button>
                      )}
                      {dups > 0 && (
                        <label className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30 cursor-pointer">
                          <input
                            type="checkbox"
                            className="h-3 w-3 accent-amber-600"
                            checked={keepDuplicates}
                            onChange={(e) => setKeepDuplicates(e.target.checked)}
                          />
                          {keepDuplicates
                            ? `${dups} duplicado(s) MANTIDO(S)`
                            : `${dups} duplicado(s) removido(s) automaticamente`}
                        </label>
                      )}
                    </div>
                  );
                })()}
                {!phoneColumn && (
                  <div className="text-sm text-muted-foreground">{csvData.rows.length} registros encontrados</div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      )}

      {/* Exclusion filter */}
      {csvData && phoneColumn && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Filtro de Exclusão</CardTitle>
            <CardDescription>Evite enviar para quem já recebeu mensagem recentemente</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center gap-3">
              <Input
                type="number"
                min={0}
                max={7}
                className="w-24"
                placeholder="0"
                value={excludeDays || ''}
                onChange={(e) => {
                  const val = parseInt(e.target.value) || 0;
                  setExcludeDays(Math.min(val, 7));
                }}
              />
              <span className="text-sm text-muted-foreground">dias (1-7, vazio = sem exclusão)</span>
            </div>
            {excludeDays > 0 && (
              <div className="text-sm space-y-1">
                {loadingExclusions ? (
                  <span className="text-muted-foreground">Buscando exclusões...</span>
                ) : (
                  <>
                    {excludedPhones.size > 0 && allPhonesCount > phones.length ? (
                      <p className="text-destructive font-medium">
                        🚫 {allPhonesCount - phones.length} contato(s) serão excluídos (já receberam disparo nos últimos {excludeDays} dias).
                        Restam {phones.length} para envio.
                      </p>
                    ) : (
                      <p className="text-muted-foreground">
                        ✅ Nenhum contato da lista recebeu disparo nos últimos {excludeDays} dias.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Custom exclusion base upload */}
            <div className="pt-3 border-t space-y-2">
              <div className="text-sm font-medium">Base de exclusão personalizada</div>
              <p className="text-xs text-muted-foreground">
                Faça upload de uma lista de números (CSV, TXT ou XLSX) que NÃO devem receber a mensagem.
                A ferramenta varre <strong>todas as colunas</strong> e reconhece qualquer formato de telefone
                — não precisa nomear a coluna.
              </p>
              <div className="flex items-center gap-3 flex-wrap">
                <label className="inline-flex">
                  <input
                    type="file"
                    accept=".csv,.txt,.xlsx,.xls"
                    className="hidden"
                    onChange={(e) => {
                      handleExclusionUpload(e);
                      e.target.value = '';
                    }}
                  />
                  <Button type="button" variant="outline" size="sm" asChild>
                    <span className="cursor-pointer">
                      <Upload className="h-4 w-4 mr-2" />
                      {customExclusions.length > 0 ? '+ Adicionar outra lista' : 'Selecionar arquivo'}
                    </span>
                  </Button>
                </label>
              </div>

              {customExclusions.length > 0 && (
                <div className="space-y-2">
                  {customExclusions.map((ex) => (
                    <div key={ex.fileName} className="rounded-md border bg-muted/40 px-3 py-2 text-sm space-y-1.5">
                      <div className="flex items-center gap-2">
                        <Badge variant="secondary" className="shrink-0">📄 {ex.fileName}</Badge>
                        <span className="text-muted-foreground">
                          {ex.phones.size} número(s) únicos · {ex.diagnostics.totalRows} linha(s)
                          {ex.diagnostics.invalidRows > 0 && ` · ${ex.diagnostics.invalidRows} sem telefone`}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="ml-auto h-7"
                          onClick={() => removeCustomExclusion(ex.fileName)}
                        >
                          Remover
                        </Button>
                      </div>
                      {ex.diagnostics.columnHits.length > 0 && (
                        <div className="text-xs text-muted-foreground pl-1">
                          Telefones detectados em:{' '}
                          {ex.diagnostics.columnHits
                            .slice(0, 5)
                            .map((c) => `${c.column} (${c.count})`)
                            .join(', ')}
                          {ex.diagnostics.columnHits.length > 5 && ` +${ex.diagnostics.columnHits.length - 5}`}
                        </div>
                      )}
                      {ex.diagnostics.sample.length > 0 && (
                        <div className="text-xs text-muted-foreground pl-1 font-mono">
                          Amostra: {ex.diagnostics.sample.join(' · ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {customExclusions.length > 0 && csvData && phoneColumn && (() => {
                const allCustom = new Set<string>();
                for (const ex of customExclusions) for (const p of ex.phones) allCustom.add(p);
                const baseUnique = new Set<string>();
                for (const r of csvData.rows) {
                  const f = formatPhone(r[phoneColumn] || '');
                  if (f.length >= 12 && f.length <= 13) baseUnique.add(f);
                }
                let matched = 0;
                for (const p of baseUnique) if (allCustom.has(p)) matched++;
                const remaining = baseUnique.size - matched;
                return (
                  <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm space-y-0.5">
                    <div>📋 Base do disparo: <strong>{baseUnique.size}</strong> número(s) únicos válidos</div>
                    <div>🚫 Base(s) de exclusão: <strong>{allCustom.size}</strong> número(s) únicos</div>
                    <div className="text-destructive font-medium">
                      ❌ Coincidências removidas: <strong>{matched}</strong>
                    </div>
                    <div className="text-primary font-medium">
                      ✅ Restam para disparar: <strong>{remaining}</strong>
                    </div>
                  </div>
                );
              })()}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Preview */}
      {csvData && phoneColumn && phones.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg flex items-center gap-2">
              <Eye className="h-5 w-5 text-primary" />
              Prévia
            </CardTitle>
            <CardDescription>Veja como a mensagem ficará antes de enviar</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* WhatsApp-style preview */}
            <div className="max-w-sm">
              <div className="rounded-2xl bg-[hsl(142,40%,95%)] p-1">
                <div className="rounded-xl bg-background shadow-sm overflow-hidden">
                  {templateAnalysis?.hasImage && imageUrl && (
                    <div className="bg-muted h-40 flex items-center justify-center">
                      <img src={imageUrl} alt="Preview" className="h-full w-full object-cover" onError={(e) => {
                        (e.target as HTMLImageElement).style.display = 'none';
                      }} />
                    </div>
                  )}
                  {templateAnalysis?.hasImage && !imageUrl && (
                    <div className="bg-muted h-40 flex items-center justify-center text-muted-foreground text-sm">
                      📷 Imagem não definida
                    </div>
                  )}
                  <div className="p-3 space-y-2">
                    <p className="text-sm whitespace-pre-wrap">
                      {getPreviewText(0) || templateAnalysis?.bodyText || 'Sem texto no body'}
                    </p>
                    {templateAnalysis?.buttons && templateAnalysis.buttons.length > 0 && (
                      <div className="space-y-1 pt-2 border-t">
                        {templateAnalysis.buttons.map((btn, i) => (
                          <div key={i} className="text-center text-sm text-primary font-medium py-2 rounded-lg bg-muted">
                            {btn.text}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Data preview table */}
            <div className="max-h-48 overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>#</TableHead>
                    <TableHead>Telefone</TableHead>
                    {templateAnalysis && Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, i) => (
                      <TableHead key={i}>Campo {i + 1} ({varMappings[i] || '—'})</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {csvData.rows.slice(0, 10).map((row, idx) => (
                    <TableRow key={idx}>
                      <TableCell>{idx + 1}</TableCell>
                      <TableCell className="font-mono text-xs">{formatPhone(row[phoneColumn] || '')}</TableCell>
                      {templateAnalysis && Array.from({ length: templateAnalysis.bodyVariableCount }).map((_, i) => (
                        <TableCell key={i} className="text-xs">{varMappings[i] ? row[varMappings[i]] || '—' : '—'}</TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {csvData.rows.length > 10 && (
                <p className="text-xs text-muted-foreground mt-2">Mostrando 10 de {csvData.rows.length}</p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Dispatch */}
      {csvData && phoneColumn && phones.length > 0 && dispatchStatus !== 'done' && (
        <Card>
          <CardContent className="pt-6 space-y-4">
            <div className="flex items-center gap-3">
              <label className="text-sm font-medium">Ambiente:</label>
              <Select value={webhookMode} onValueChange={(v: 'producao' | 'teste') => setWebhookMode(v)}>
                <SelectTrigger className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="producao">🟢 Produção</SelectItem>
                  <SelectItem value="teste">🟡 Teste</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {dispatchStatus === 'running' && (
              <>
                <Progress value={progress} className="h-3" />
                <p className="text-sm text-muted-foreground">
                  Enviando: {currentIndex} de {phones.length} ({Math.round(progress)}%)
                </p>
              </>
            )}

            {dispatchStatus === 'idle' && phones.length >= LARGE_BASE_RECOMMENDATION_THRESHOLD && !isWatiAccount(selectedConsultant) && (
              <div className="rounded-lg border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/30 p-5 space-y-3">
                <div className="flex items-start gap-3">
                  <XCircle className="h-6 w-6 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-base font-bold uppercase tracking-wide text-amber-800 dark:text-amber-300">
                      Base grande — {phones.length} contatos
                    </p>
                    <p className="text-sm text-amber-800/90 dark:text-amber-200/90 mt-1">
                      É <strong>recomendado</strong> separar este disparo em horários/dias diferentes para preservar a
                      qualidade do número. Não é obrigatório — se preferir, dispare tudo agora (o sistema divide em
                      lotes técnicos automaticamente).
                    </p>
                  </div>
                </div>
                <div className="flex gap-3 flex-wrap">
                  <Button onClick={() => setShowSplitDialog(true)} className="gap-2">
                    <Calendar className="h-4 w-4" /> Dividir em partes
                  </Button>
                  <Button variant="outline" onClick={() => startDispatch()} className="gap-2">
                    <Play className="h-4 w-4" /> Disparar tudo agora
                  </Button>
                </div>
              </div>
            )}
            <div className="flex gap-3 flex-wrap">
              {dispatchStatus === 'idle' && (
                <>
                  <div className="flex items-center gap-3 flex-wrap">
                    <label className="text-sm font-medium">Quando disparar:</label>
                    <ToggleGroup
                      type="single"
                      value={dispatchMode}
                      onValueChange={(v) => v && setDispatchMode(v as 'agora' | 'agendar')}
                      className="border rounded-md"
                    >
                      <ToggleGroupItem value="agora" className="gap-1.5 px-3 text-sm data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">
                        <Play className="h-3.5 w-3.5" /> Agora
                      </ToggleGroupItem>
                      <ToggleGroupItem value="agendar" className="gap-1.5 px-3 text-sm data-[state=on]:bg-primary data-[state=on]:text-primary-foreground">
                        <Calendar className="h-3.5 w-3.5" /> Agendar
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                  <div className="flex gap-3 flex-wrap">
                    {dispatchMode === 'agora' ? (
                      <Button onClick={() => startDispatch()} size="lg" className="gap-2">
                        <Play className="h-4 w-4" /> Disparar para {phones.length} contatos
                        {webhookMode === 'teste' && <Badge variant="outline" className="ml-1">TESTE</Badge>}
                      </Button>
                    ) : (
                      <Button
                        onClick={() => setShowScheduleDialog(true)}
                        size="lg"
                        className="gap-2"
                        disabled={!selectedConsultant || !selectedTemplate || !campaignName.trim() || !curso.trim() || phones.length === 0}
                      >
                        <Calendar className="h-4 w-4" /> Escolher data e agendar
                      </Button>
                    )}
                    <Button
                      onClick={() => setShowTestDialog(true)}
                      size="lg"
                      variant="outline"
                      className="gap-2"
                      disabled={!selectedConsultant || !selectedTemplate}
                    >
                      <TestTube2 className="h-4 w-4" /> Enviar teste para 1 número
                    </Button>
                    <Button
                      onClick={() => setShowSplitDialog(true)}
                      size="lg"
                      variant="outline"
                      className="gap-2"
                      disabled={!selectedConsultant || !selectedTemplate || !campaignName.trim() || !curso.trim() || phones.length < 2}
                    >
                      <Split className="h-4 w-4" /> Dividir em partes/horários
                    </Button>
                    <Button
                      onClick={() => navigate('/testes-ab', { state: { fromCampaign: { consultor: selectedConsultant, campaignName, curso, tipo } } })}
                      size="lg"
                      variant="outline"
                      className="gap-2"
                    >
                      <FlaskConical className="h-4 w-4" /> Criar como Teste A/B
                      <Badge variant="outline" className="ml-1 text-[9px] uppercase tracking-wider bg-amber-100 text-amber-800 border-amber-300">beta</Badge>
                    </Button>
                  </div>
                </>
              )}
              {(dispatchStatus === 'running' || dispatchStatus === 'paused') && (
                <Button
                  variant={pauseRef.current ? 'default' : 'outline'}
                  onClick={() => {
                    pauseRef.current = !pauseRef.current;
                    setDispatchStatus(pauseRef.current ? 'paused' : 'running');
                    if (campaignIdRef.current) {
                      supabase.from('campaigns').update({ status: pauseRef.current ? 'paused' : 'running' } as any).eq('id', campaignIdRef.current);
                    }
                  }}
                  className="gap-2"
                >
                  {pauseRef.current ? <><Play className="h-4 w-4" /> Retomar</> : <><Pause className="h-4 w-4" /> Pausar</>}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Results */}
      {(successCount > 0 || errorCount > 0) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Resultado do Disparo</CardTitle>
            <CardDescription>
              <span className="flex gap-4">
                <span className="flex items-center gap-1 text-primary">
                  <CheckCircle2 className="h-4 w-4" /> {successCount} enviados
                </span>
                <span className="flex items-center gap-1 text-destructive">
                  <XCircle className="h-4 w-4" /> {errorCount} erros
                </span>
                <span className="text-muted-foreground">
                  {currentIndex} de {phones.length} processados
                </span>
              </span>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* Show only last 6 dispatches in real-time */}
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground font-medium">Últimos envios:</p>
              {results.map((r, i) => (
                <div key={i} className="flex items-center gap-2 text-sm py-1 px-2 rounded bg-muted/50">
                  {r.status === 'success' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-primary shrink-0" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
                  )}
                  <span className="font-mono text-xs">{r.phone}</span>
                  {r.error && <span className="text-xs text-destructive truncate ml-auto max-w-[50%]">{r.error}</span>}
                </div>
              ))}
            </div>

            {/* Erros agrupados por motivo (apenas quando há erros do disparo atual) */}
            <ErrorGroups errors={allResultsRef.current.filter((r) => r.status === 'error').map((r) => ({ phone: r.phone, error: r.error }))} />

            {dispatchStatus === 'done' && (
              <div className="mt-4 space-y-3">
                <div className="flex items-center gap-3">
                  <label className="text-sm font-medium">Ambiente para reenvio:</label>
                  <Select value={webhookMode} onValueChange={(v: 'producao' | 'teste') => setWebhookMode(v)}>
                    <SelectTrigger className="w-48">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="producao">🟢 Produção</SelectItem>
                      <SelectItem value="teste">🟡 Teste</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex gap-3">
                  {errorCount > 0 && (
                    <Button variant="outline" className="gap-2" onClick={() => retryDispatch('errors')}>
                      <RefreshCw className="h-4 w-4" /> Refazer somente erros ({errorCount})
                    </Button>
                  )}
                  <Button variant="outline" className="gap-2" onClick={() => retryDispatch('all')}>
                    <RefreshCw className="h-4 w-4" /> Refazer disparo completo ({successCount + errorCount})
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
      <InvalidPhonesDialog
        open={showInvalidDialog}
        onOpenChange={setShowInvalidDialog}
        invalidEntries={invalidEntries}
      />

      <TestSendDialog
        open={showTestDialog}
        onOpenChange={setShowTestDialog}
        consultant={selectedConsultant}
        template={selectedTemplate}
        analysis={templateAnalysis}
        imageUrl={imageUrl}
        sampleVariables={sampleVariables}
        userId={user?.id || ''}
      />

      <ScheduleDispatchDialog
        open={showScheduleDialog}
        onOpenChange={setShowScheduleDialog}
        nome={campaignName}
        curso={curso}
        tipo={tipo}
        consultant={selectedConsultant}
        templateName={selectedTemplate?.name || ''}
        csvFileName={csvFileName || null}
        webhookMode={webhookMode}
        buildPayloads={buildAllPayloads}
        onScheduled={() => navigate('/agendamentos')}
      />

      <SplitDispatchDialog
        open={showSplitDialog}
        onOpenChange={setShowSplitDialog}
        total={phones.length}
        tipo={tipo}
        onConfirm={(parts) => startDispatch(parts)}
      />



      <ConfirmDispatchDialog
        open={!!confirmDispatch}
        summary={confirmDispatch?.summary || null}
        onCancel={() => {
          confirmDispatch?.resolve(false);
          setConfirmDispatch(null);
        }}
        onConfirm={() => {
          confirmDispatch?.resolve(true);
          setConfirmDispatch(null);
        }}
      />

      <CancelCountdownOverlay
        open={!!cancelCountdown}
        seconds={15}
        onCancel={() => {
          cancelCountdown?.resolve(false);
          setCancelCountdown(null);
        }}
        onSendNow={() => {
          cancelCountdown?.resolve(true);
          setCancelCountdown(null);
        }}
        onElapsed={() => {
          cancelCountdown?.resolve(true);
          setCancelCountdown(null);
        }}
      />





      <AlertDialog
        open={!!postDispatchModal}
        onOpenChange={(o) => { if (!o) setPostDispatchModal(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              {postDispatchModal?.kind === 'error' ? (
                <><XCircle className="h-6 w-6 text-destructive" /> Falha ao enviar lote</>
              ) : postDispatchModal?.kind === 'test' ? (
                <><TestTube2 className="h-6 w-6 text-yellow-500" /> Teste enviado para a fila</>
              ) : (
                <><CheckCircle2 className="h-6 w-6 text-primary" /> Disparo enviado para a fila</>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {postDispatchModal?.kind === 'error' ? (
                  <p className="text-destructive">{postDispatchModal?.msg || 'Erro desconhecido.'} Os dados foram salvos — use "Reenviar Tudo" no Acompanhamento.</p>
                ) : postDispatchModal?.kind === 'test' ? (
                  <p>O array foi enviado, mas o N8N em modo teste dispara apenas 1 mensagem (sem loop). Acompanhe o resultado em tempo real.</p>
                ) : (
                  <p>{postDispatchModal?.count} mensagens enfileiradas no N8N. O processamento acontece em background — você pode acompanhar o status em tempo real.</p>
                )}
                {selectedConsultant && selectedTemplate && (
                  <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-1">
                    <div><span className="text-muted-foreground">Campanha:</span> <span className="font-medium text-foreground">{campaignName || '—'}</span></div>
                    <div><span className="text-muted-foreground">Consultor:</span> <span className="font-medium text-foreground">{selectedConsultant.nome}</span></div>
                    <div><span className="text-muted-foreground">Template:</span> <span className="font-medium text-foreground">{selectedTemplate.name}</span></div>
                    <div><span className="text-muted-foreground">Ambiente:</span> <span className="font-medium text-foreground">{webhookMode === 'teste' ? '🟡 Teste' : '🟢 Produção'}</span></div>
                  </div>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Ficar nesta tela</AlertDialogCancel>
            <AlertDialogAction onClick={() => { setPostDispatchModal(null); navigate('/acompanhamento'); }}>
              Ir para Acompanhamento
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
