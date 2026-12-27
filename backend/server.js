require('dotenv').config();
const jsonServer = require('json-server');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const { spawn } = require('child_process');
const multer = require('multer');

const server = jsonServer.create();
const middlewares = jsonServer.defaults();

// Free OpenRouter models are unreliable (rate limits, upstream overload, models
// going paid). Try each in order and fall back to the next on a recoverable error.
const OPENROUTER_MODEL_CHAIN = [
  'openai/gpt-oss-20b',
];
const callOpenRouterWithFallback = async (openRouterKey, { systemPrompt, userPrompt, messages, temperature = 0.3 }) => {
  const chatMessages = messages || [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt }
  ];
  let lastErrText = '';
  const attempted = [];
  for (const model of OPENROUTER_MODEL_CHAIN) {
    attempted.push(model);
    console.log(`Calling OpenRouter with model: ${model}...`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000); // 20s budget per model
    let resp;
    try {
      resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${openRouterKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://appagent.up.railway.app',
          'X-Title': 'AppAgent'
        },
        body: JSON.stringify({ model, messages: chatMessages, temperature })
      });
    } catch (e) {
      lastErrText = e.name === 'AbortError' ? `Tiempo de espera agotado con ${model}` : `Error de red con ${model}: ${e.message}`;
      console.warn(lastErrText);
      continue;
    } finally {
      clearTimeout(timeout);
    }
    if (resp.ok) {
      const data = await resp.json();
      let content = data?.choices?.[0]?.message?.content?.trim() || '';
      // Some models (e.g. DeepSeek R1) emit <think>...</think> reasoning before the real answer
      content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (content) return { ok: true, content };
      lastErrText = 'Respuesta vacía del modelo ' + model;
      continue;
    }
    lastErrText = await resp.text();
    console.warn(`Model ${model} failed:`, lastErrText);
    // 429 (rate limit), 502/503 (upstream overload) and 404 (model gone) are all worth retrying with the next model
    if (![429, 404, 500, 502, 503].includes(resp.status)) break;
  }
  const summary = attempted.length > 1
    ? `Se intentaron ${attempted.length} modelos gratuitos (${attempted.join(', ')}) y todos fallaron. Último error (${attempted[attempted.length - 1]}): ${lastErrText}`
    : lastErrText;
  return { ok: false, error: summary };
};

// Use Railway volume path if available, otherwise use local directory
const dataDir = process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
const dbFile = path.join(dataDir, 'db.json');
const defaultDbFile = path.join(__dirname, 'db.json');

// If the database doesn't exist in the volume, copy the default one
if (dataDir !== __dirname && !fs.existsSync(dbFile)) {
  console.log(`Database not found at ${dbFile}. Copying default db.json...`);
  try {
    fs.copyFileSync(defaultDbFile, dbFile);
  } catch (error) {
    console.error("Error copying db.json:", error);
  }
}

// READ-ONLY startup checks: the server NEVER writes to db.json on boot.
// (Migrations and structure fixes were removed on purpose to protect the data.)
try {
  const dbData = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const requiredKeys = ['orders', 'quotes', 'reports', 'expenses', 'archived_orders', 'ai_reports', 'todos', 'ald_billings', 'cn_billings', 'la_ascension_billings', 'fleet_users'];
  const missing = requiredKeys.filter(k => !dbData[k]);
  if (missing.length > 0) console.warn(`WARNING: db.json is missing collections: ${missing.join(', ')} (not modified)`);
  console.log(`DB loaded: ${(dbData.orders || []).length} orders, ${(dbData.expenses || []).length} expenses.`);
} catch (e) {
  console.error("Error reading db.json (file left untouched):", e.message);
}

// Auto-backup on startup: read-only copy of db.json. Skips backup when the DB
// looks empty so a wipe never rotates out the good backups.
try {
  const backupDir = path.join(dataDir, 'backups');
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const dbData = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const hasData = (dbData.orders || []).length > 0 || (dbData.expenses || []).length > 0;
  if (hasData) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFile = path.join(backupDir, `db_${stamp}.json`);
    fs.copyFileSync(dbFile, backupFile);
    const backups = fs.readdirSync(backupDir).filter(f => f.startsWith('db_')).sort();
    if (backups.length > 10) backups.slice(0, backups.length - 10).forEach(f => fs.unlinkSync(path.join(backupDir, f)));
    console.log(`Backup created: ${backupFile}`);
  } else {
    console.log('DB is empty — skipping startup backup to preserve existing backups.');
  }
} catch (e) {
  console.error("Backup error:", e.message);
}

const router = jsonServer.router(dbFile);

// ⚠ NO QUITAR. json-server borra en cascada todo documento con un campo "algoId" cuyo
// registro no exista en la colección "algos". Como existe la colección `citas`, al borrar
// CUALQUIER cosa (un gasto, una tarea, una cotización) se eliminaban todas las órdenes
// venidas de una cita (campo citaId). Se desactiva; la única cascada válida (orden ->
// sus cotizaciones y reportes) se hace explícitamente más abajo.
router.db._.getRemovable = () => [];

// PDF uploads directory (persists via Railway volume)
const uploadsDir = path.join(dataDir, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ts = Date.now();
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${ts}_${safe}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Solo se permiten archivos PDF'));
  }
});

server.use(cors());
server.use(middlewares);
server.use(jsonServer.bodyParser);

// ───────── Bitácora de auditoría (órdenes y cotizaciones) ─────────
// Ver backend/audit.js. Solo registra; nunca modifica la base de datos.
const audit = require('./audit');
audit.init(dataDir);
const auditOrigen = (req) => ({
  ip: String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim(),
  navegador: String(req.headers['user-agent'] || '').slice(0, 90),
  desde: String(req.headers.origin || req.headers.referer || '').slice(0, 90),
});
const auditOrden = (o) => o && ({ id: o.id, placa: o.placa, cliente: o.cliente, marca: o.marca, modelo: o.modelo, anio: o.anio, estado: o.estado, fecha: o.fecha, fechaEntrega: o.fechaEntrega, metodoPago: o.metodoPago, citaId: o.citaId, km: o.kilometraje });
const auditItems = (items) => (items || []).map(i => ({ d: i.descripcion, c: i.cantidad, p: i.precio, iva: i.aplicaIva ? 1 : undefined }));
const auditTotal = (items) => (items || []).reduce((t, i) => t + (Number(i.precio) || 0) * (Number(i.cantidad) || 1), 0);
// Copia completa de una orden + cotizaciones + reportes (sin fotos) para poder reconstruirla.
const auditSnapshotOrden = (orderId) => {
  try {
    const db = router.db;
    const orden = db.get('orders').find(o => String(o.id) === String(orderId)).value();
    return {
      orden,
      cotizaciones: db.get('quotes').filter(q => String(q.orderId) === String(orderId)).value(),
      reportes: db.get('reports').filter(r => String(r.orderId) === String(orderId)).value(),
    };
  } catch { return null; }
};
server.use((req, res, next) => {
  try {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const seg = req.path.split('/').filter(Boolean);
    const col = seg[0];
    if (col !== 'orders' && col !== 'quotes') return next();
    const id = seg[1];
    const db = router.db;
    const metodo = req.method;
    const origen = auditOrigen(req);
    let antes = null, snap = null;
    if (id) {
      antes = db.get(col).find(x => String(x.id) === String(id)).value();
      antes = antes ? JSON.parse(JSON.stringify(antes)) : null;
      if (metodo === 'DELETE' && antes) snap = col === 'orders' ? auditSnapshotOrden(id) : { cotizacion: antes };
    }
    res.on('finish', () => {
      try {
        if (res.statusCode >= 400) return;
        if (col === 'orders') {
          const ahora = id ? db.get('orders').find(x => String(x.id) === String(id)).value() : res.locals?.data;
          if (metodo === 'POST') {
            audit.registrar('ORDEN_CREADA', { origen: 'api', ...origen, orden: auditOrden(ahora) });
          } else if (metodo === 'DELETE') {
            audit.registrar('ORDEN_ELIMINADA', { origen: 'api', ...origen, orden: auditOrden(antes), copia: snap });
          } else if (ahora) {
            const cambios = Object.keys(req.body || {}).filter(k => k !== 'fotos' && JSON.stringify(antes?.[k]) !== JSON.stringify(ahora[k]));
            if (antes && antes.estado !== ahora.estado) {
              audit.registrar('ORDEN_ESTADO', { ...origen, orden: auditOrden(ahora), de: antes.estado, a: ahora.estado });
              if (ahora.estado === 'Entregado') {
                const q = (typeof cotizacionReal === 'function') ? cotizacionReal(ahora.id) : null;
                audit.registrar('ORDEN_ENTREGADA', { ...origen, orden: auditOrden(ahora), total: auditTotal(q?.items), items: auditItems(q?.items) });
              }
            } else if (cambios.length) {
              audit.registrar('ORDEN_EDITADA', { ...origen, orden: auditOrden(ahora), cambios: Object.fromEntries(cambios.map(k => [k, { antes: antes?.[k], despues: ahora[k] }])) });
            }
          }
        } else {
          const ahora = id ? db.get('quotes').find(x => String(x.id) === String(id)).value() : res.locals?.data;
          if (metodo === 'DELETE') {
            audit.registrar('COTIZACION_ELIMINADA', { ...origen, ordenId: antes?.orderId, slot: antes?.slot, copia: snap });
          } else if (ahora) {
            const antesItems = antes?.items || [];
            const huboCambio = metodo === 'POST' || JSON.stringify(auditItems(antesItems)) !== JSON.stringify(auditItems(ahora.items));
            if (huboCambio) {
              audit.registrar(metodo === 'POST' ? 'COTIZACION_CREADA' : 'COTIZACION_EDITADA', {
                ...origen, ordenId: ahora.orderId, cotizacionId: ahora.id,
                tipo: String(ahora.slot) === '2' ? 'borrador' : 'real', slot: ahora.slot,
                nItems: (ahora.items || []).length, total: auditTotal(ahora.items), items: auditItems(ahora.items),
                ...(metodo !== 'POST' ? { totalAntes: auditTotal(antesItems), nItemsAntes: antesItems.length } : {}),
              });
            }
          }
        }
      } catch (e) { console.error('Auditoría falló:', e.message); }
    });
  } catch (e) { console.error('Auditoría (previo) falló:', e.message); }
  next();
});

// Al borrar una orden se van sus cotizaciones, reportes e informes IA, y nada más.
// (Va después de la bitácora, que ya tomó la copia completa.)
server.use('/orders', (req, res, next) => {
  try {
    const id = req.method === 'DELETE' && req.path.split('/').filter(Boolean)[0];
    if (id && router.db.get('orders').find(o => String(o.id) === String(id)).value()) {
      for (const c of ['quotes', 'reports', 'ai_reports']) {
        // .value(): sin escribir a disco; la escritura la hace json-server al borrar la orden.
        if (router.db.has(c).value()) router.db.get(c).remove(x => String(x.orderId) === String(id)).value();
      }
    }
  } catch (e) { console.error('Borrado de dependientes falló:', e.message); }
  next();
});

// Descarga de la bitácora (mes en curso por defecto) y vista en texto plano.
server.get('/api/audit-log', (req, res) => {
  const mes = String(req.query.mes || '');
  if (req.query.lista) return res.json({ meses: audit.meses() });
  const f = audit.rutaMes(mes);
  if (!f) return res.status(404).json({ error: 'No hay bitácora para ese mes', meses: audit.meses() });
  res.download(f);
});
server.get('/api/audit-log/texto', (req, res) => {
  try {
    res.type('text/plain; charset=utf-8').send(audit.leerTexto(String(req.query.mes || ''), req.query.ultimas));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Upload PDF for an order
server.post('/api/orders/:orderId/pdfs', upload.single('pdf'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No se recibió ningún archivo' });
    const { orderId } = req.params;
    const db = router.db;
    const order = db.get('orders').find(o => String(o.id) === String(orderId)).value();
    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });

    const newPdf = {
      id: Date.now(),
      filename: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      uploadedAt: new Date().toISOString()
    };
    const pdfs = [...(order.pdfs || []), newPdf];
    db.get('orders').find(o => String(o.id) === String(orderId)).assign({ pdfs }).write();
    res.json(newPdf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Download a PDF
server.get('/api/orders/:orderId/pdfs/:filename', (req, res) => {
  const filePath = path.join(uploadsDir, req.params.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Archivo no encontrado' });
  res.download(filePath, req.params.filename);
});

// Delete a PDF
server.delete('/api/orders/:orderId/pdfs/:fileId', (req, res) => {
  try {
    const { orderId, fileId } = req.params;
    const db = router.db;
    const order = db.get('orders').find(o => String(o.id) === String(orderId)).value();
    if (!order) return res.status(404).json({ error: 'Orden no encontrada' });

    const target = (order.pdfs || []).find(p => String(p.id) === String(fileId));
    if (target) {
      const filePath = path.join(uploadsDir, target.filename);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    const pdfs = (order.pdfs || []).filter(p => String(p.id) !== String(fileId));
    db.get('orders').find(o => String(o.id) === String(orderId)).assign({ pdfs }).write();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Download full database backup
server.get('/api/backup-db', (req, res) => {
  try {
    const data = fs.readFileSync(dbFile, 'utf8');
    const stamp = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Disposition', `attachment; filename="db_backup_${stamp}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// AI analytics chat: answers business questions using the database (READ-ONLY)
server.post('/api/chat-analytics', async (req, res) => {
  try {
    const { messages } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Se requiere el historial de mensajes' });
    }
    const openRouterKey = process.env.OPENROUTER_API_KEY;
    if (!openRouterKey) return res.status(500).json({ error: 'Falta OPENROUTER_API_KEY' });

    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const quotesByOrder = {};
    (db.quotes || []).forEach(q => { (quotesByOrder[q.orderId] = quotesByOrder[q.orderId] || []).push(q); });
    const calcTotals = (o) => {
      const qs = quotesByOrder[o.id] || [];
      // Una orden puede tener hasta 2 cotizaciones, pero solo la real (slot 1,
      // o sin "slot" en cotizaciones viejas) cuenta aquí — el slot 2 es un
      // borrador privado del admin y nunca debe aparecer en analítica.
      const real = qs.find(x => x.slot === 1) || qs.find(x => x.slot !== 2);
      let total = 0, iva = 0; const items = [];
      (real?.items || []).forEach(i => {
        const lt = (Number(i.precio) || 0) * (Number(i.cantidad) || 1);
        total += lt + (i.aplicaIva ? lt * 0.19 : 0);
        if (i.aplicaIva) iva += lt * 0.19;
        items.push(`${i.descripcion} x${i.cantidad || 1} $${Math.round(Number(i.precio) || 0)}`);
      });
      return { total: Math.round(total), iva: Math.round(iva), items };
    };

    const allOrders = db.orders || [];
    const orderLines = allOrders.slice(-250).map(o => {
      const t = calcTotals(o);
      return `#${o.id}|${o.placa}|${o.cliente}|${[o.marca, o.modelo, o.anio].filter(Boolean).join(' ')}|${o.estado}|${(o.fecha || '').split('T')[0]}|pago:${o.metodoPago || '-'}|total:$${t.total}|iva:$${t.iva}|items:[${t.items.join('; ')}]`;
    }).join('\n');

    const allExpenses = db.expenses || [];
    const expenseLines = allExpenses.slice(-400).map(g =>
      `${g.fecha || '?'}|${g.concepto}|${g.categoria || 'sin categoría'}|${g.metodoPago || '-'}|$${g.monto}`
    ).join('\n');

    const dataContext = `FECHA ACTUAL: ${new Date().toISOString().split('T')[0]}

ÓRDENES DE SERVICIO (${allOrders.length} en total; formato: id|placa|cliente|vehículo|estado|fecha ingreso|método pago|total facturado|iva|items cotizados):
${orderLines}

GASTOS (${allExpenses.length} en total; formato: fecha|concepto|categoría|método de pago|monto):
${expenseLines}

NOTAS:
- Estados de órdenes activas: Recepción, Proceso, Calidad, Ingresos Rápidos. Estado final: Entregado.
- "Ingreso Rápido" como cliente = órdenes exprés varias, no un cliente real.
- Los ingresos reales corresponden a órdenes en estado Entregado.`;

    const systemPrompt = `Eres el analista financiero del Taller Automotriz. Respondes preguntas del dueño sobre su negocio usando ÚNICAMENTE los datos reales entregados abajo. Responde SIEMPRE en español. Si la respuesta no está en los datos, dilo claramente en lugar de inventar.

FORMATO DE RESPUESTA (OBLIGATORIO — síguelo siempre):
1. Primera línea: la respuesta directa a la pregunta, empezando con un emoji apropiado (💰 📊 🚗 📈 📉 ⚠️ ✅) y la cifra o dato clave en negrita con **asteriscos dobles**.
2. Luego, si aplica, una sección con detalle usando viñetas que empiecen con "• ". Máximo 6 viñetas.
3. Los títulos de sección van en negrita: **Detalle:**, **Comparación:**, etc.
4. Todas las cifras en pesos colombianos con puntos de miles: $1.250.000 (nunca decimales).
5. En comparaciones usa ▲ para subidas y ▼ para bajadas, con el porcentaje.
6. Si hiciste un cálculo, ciérralo con una línea: 💡 *Cálculo: ingresos - gastos = resultado*
7. Máximo 12 líneas en total. Prohibido: tablas markdown, encabezados con #, bloques de código, respuestas largas.

Ejemplo de respuesta bien formateada:
💰 Este mes has facturado **$42.537.920** en 41 vehículos.

**Detalle:**
• Órdenes entregadas: 41
• Ticket promedio: $1.037.510
• Mejor cliente: La Ascension ($6.021.400)

**Comparación:** ▼ 4% frente al mismo punto de junio.

${dataContext}`;

    const result = await callOpenRouterWithFallback(openRouterKey, {
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages.slice(-10).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }))
      ],
      temperature: 0.2
    });
    if (!result.ok) {
      console.error('Chat analytics OpenRouter error:', result.error);
      return res.status(502).json({ error: 'Error de OpenRouter API', details: result.error });
    }
    res.json({ reply: result.content });
  } catch (e) {
    console.error('Error in /api/chat-analytics:', e);
    res.status(500).json({ error: e.message });
  }
});

// Storage diagnostics: is the volume mounted? which backups exist and what do they contain?
server.get('/api/storage-info', (req, res) => {
  try {
    const backupDir = path.join(dataDir, 'backups');
    const backups = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).sort().reverse().map(f => {
      let orders = null, expensesCount = null;
      try {
        const b = JSON.parse(fs.readFileSync(path.join(backupDir, f), 'utf8'));
        orders = (b.orders || []).length;
        expensesCount = (b.expenses || []).length;
      } catch (_) {}
      return { file: f, size: fs.statSync(path.join(backupDir, f)).size, orders, expenses: expensesCount };
    }) : [];
    const dbData = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    res.json({
      volumeMounted: !!process.env.RAILWAY_VOLUME_MOUNT_PATH,
      volumePath: process.env.RAILWAY_VOLUME_MOUNT_PATH || null,
      dataDir,
      counts: Object.fromEntries(Object.entries(dbData).map(([k, v]) => [k, Array.isArray(v) ? v.length : 'obj'])),
      backups,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Restore the database from a backup file (keeps a safety copy of the current state)
server.post('/api/restore-backup', (req, res) => {
  try {
    const { filename } = req.body || {};
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      return res.status(400).json({ error: 'filename inválido' });
    }
    const backupPath = path.join(dataDir, 'backups', filename);
    if (!fs.existsSync(backupPath)) return res.status(404).json({ error: 'Backup no encontrado' });
    const data = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(dbFile, path.join(dataDir, 'backups', `pre-restore_${stamp}.json`));
    fs.writeFileSync(dbFile, JSON.stringify(data, null, 2));
    if (router.db && typeof router.db.setState === 'function') { router.db.setState(data); }
    res.json({ message: `Base de datos restaurada desde ${filename}`, orders: (data.orders || []).length, expenses: (data.expenses || []).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual, explicit-only provisioning: add a brand-new EMPTY collection key if
// (and only if) it doesn't already exist. Never touches or modifies any existing
// key/data. This never runs automatically — it must be POSTed to on purpose,
// same pattern as /api/migrate-ai-reports below. Needed because json-server's
// REST routes for a resource only exist if the key was present in db.json when
// the router was created at boot.
server.post('/api/ensure-collection', (req, res) => {
  try {
    const { name } = req.body || {};
    if (!name || !/^[a-z_]+$/.test(name)) return res.status(400).json({ error: 'Nombre de colección inválido' });
    const dbData = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (dbData[name] !== undefined) {
      return res.json({ message: `La colección "${name}" ya existía. No se modificó nada.`, created: false });
    }
    dbData[name] = [];
    fs.writeFileSync(dbFile, JSON.stringify(dbData, null, 2));
    res.json({ message: `Colección "${name}" creada vacía. El servidor necesita reiniciarse para exponer sus rutas REST.`, created: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// One-time cleanup: move AI reports (no items field) from reports → ai_reports
server.post('/api/migrate-ai-reports', (req, res) => {
  try {
    const db = router.db;
    const allReports = db.get('reports').value() || [];
    const corrupt = allReports.filter(r => !r.items);
    const clean   = allReports.filter(r =>  r.items);

    if (corrupt.length === 0) {
      return res.json({ message: 'Nada que limpiar, todo está bien.', moved: 0 });
    }

    // Move corrupt reports to ai_reports
    corrupt.forEach(r => db.get('ai_reports').push(r).value());
    // Keep only valid reports
    db.set('reports', clean).write();

    res.json({ message: `Se movieron ${corrupt.length} reporte(s) de IA a ai_reports.`, moved: corrupt.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Fleet user login
server.post('/api/fleet-login', (req, res) => {
  try {
    const { usuario, password } = req.body;
    if (!usuario || !password) return res.status(400).json({ error: 'Faltan credenciales' });
    const db = router.db;
    const user = db.get('fleet_users').find(u => u.usuario === usuario && u.password === password).value();
    if (!user) return res.status(401).json({ error: 'Credenciales incorrectas' });
    const { password: _pw, ...safeUser } = user;
    res.json(safeUser);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Analyze expense image with AI vision
server.post('/api/analyze-expense-image', async (req, res) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64) return res.status(400).json({ error: 'Se requiere imageBase64' });

    // Prueba cada llave configurada: si una quedó vieja (401), usa la siguiente.
    const llaves = [['OPENROUTER_EXPENSE_KEY', process.env.OPENROUTER_EXPENSE_KEY], ['OPENROUTER_API_KEY', process.env.OPENROUTER_API_KEY]]
      .filter(([, v]) => v && v.trim())
      .filter(([, v], i, arr) => arr.findIndex(([, w]) => w === v) === i);
    if (!llaves.length) return res.status(500).json({ error: 'Falta OPENROUTER_EXPENSE_KEY' });

    const llamar = (openRouterKey) => fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openRouterKey.trim()}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://appagent.up.railway.app',
        'X-Title': 'AppAgent'
      },
      body: JSON.stringify({
        model: 'openai/gpt-4o-mini',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: `data:${mimeType || 'image/jpeg'};base64,${imageBase64}` }
              },
              {
                type: 'text',
                text: `Analiza esta imagen de un recibo, factura o comprobante de gasto. Extrae los datos y responde SOLO con un objeto JSON válido con estas claves exactas:
{
  "fecha": "YYYY-MM-DD o null si no se ve",
  "concepto": "lista detallada de TODOS los ítems/productos o servicios que aparecen en el recibo, uno por uno, separados por coma. Para cada ítem usa su nombre tal como aparece en el recibo y, si tiene cantidad mayor a 1, agrégala como 'xN' al final (ej: 'Filtro de aceite, Pastillas de freno delanteras, Bujía de encendido x4'). No resumas ni agrupes los ítems en una sola frase genérica — lista cada línea del recibo por separado. Si el recibo no detalla ítems individuales (ej. un recibo de servicios), describe brevemente el gasto general en su lugar.",
  "monto": número entero sin símbolos ni puntos ni comas (ej: 45000),
  "metodoPago": "Efectivo" o "Nequi" o "Bancolombia" o "Banco de Bogota" o "Tarjeta" (infiere si puedes, sino "Efectivo"),
  "categoria": "Repuestos" o "Insumos" o "Nómina" o "Arriendo" o "Servicios Públicos" o "Herramientas" o "Impuestos" o "Otros" (clasifica según el contenido del recibo),
  "vendedor": "nombre del negocio, tienda o persona que vendió/emitió el recibo, tal como aparece en el encabezado o firma. null si no se ve.",
  "facturaConIva": true o false — true SOLO si el recibo muestra explícitamente el IVA discriminado (ej. una línea "IVA" o "IVA (19%)" con su valor); false si no aparece IVA discriminado o no es claro,
  "ivaValor": número entero sin símbolos ni puntos ni comas con el valor TOTAL en pesos del IVA discriminado en el recibo (suma si hay varias líneas de IVA; ej: 7125). null si no aparece el valor del IVA. No lo calcules ni lo estimes: solo lo que el recibo muestra
}
No incluyas texto adicional, solo el JSON.`
              }
            ]
          }
        ],
        temperature: 0.1
      })
    });

    let response, fallos = [];
    for (const [nombre, valor] of llaves) {
      response = await llamar(valor);
      if (response.ok) break;
      const detalle = await response.text();
      fallos.push(`${nombre}: ${response.status} ${detalle.slice(0, 200)}`);
      console.error('[analyze-expense-image] fallo con', nombre, response.status, detalle.slice(0, 200));
      if (response.status !== 401 && response.status !== 402 && response.status !== 403) break;
    }
    if (!response.ok) {
      return res.status(502).json({ error: 'Error de OpenRouter', details: fallos.join(' | ') });
    }

    const result = await response.json();
    let content = result.choices?.[0]?.message?.content?.trim() || '';
    if (content.startsWith('```')) {
      content = content.replace(/^```json?/, '').replace(/```$/, '').trim();
    }

    const data = JSON.parse(content);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Custom routes can be added here
server.post('/api/generate-ai-report', async (req, res) => {
  try {
    const { orderId, selectedItems, allQuotes, notes } = req.body;
    if (!orderId) {
      return res.status(400).json({ error: "orderId is required" });
    }

    // Get DB data
    const db = router.db; // lowdb instance used by json-server
    const parsedOrderId = isNaN(orderId) ? orderId : Number(orderId);
    const order = db.get('orders').find(o => String(o.id) === String(parsedOrderId)).value();
    if (!order) {
      return res.status(404).json({ error: `Order with ID ${orderId} not found` });
    }

    // La orden puede tener hasta 2 cotizaciones, pero el informe IA solo usa
    // la real (slot 1, o sin "slot" en cotizaciones viejas) — el slot 2 es un
    // borrador privado del admin que nunca debe salir en un informe oficial.
    const orderQuotes = db.get('quotes').filter(q => String(q.orderId) === String(order.id)).value() || [];
    const realQuote = orderQuotes.find(q => q.slot === 1) || orderQuotes.find(q => q.slot !== 2);
    const allItems = realQuote?.items || [];

    // Determine which items to include
    let itemsToAnalyze = [];
    if (allItems.length > 0) {
      if (allQuotes) {
        itemsToAnalyze = allItems;
      } else if (selectedItems && Array.isArray(selectedItems)) {
        // Handle both index (number) and description (string) matching
        itemsToAnalyze = allItems.filter((item, index) =>
          selectedItems.includes(index) || 
          selectedItems.includes(item.descripcion) ||
          selectedItems.includes(String(index))
        );
      }
    }

    // Build the prompt for OpenRouter
    const vehicleDesc = `${order.marca} ${order.modelo} (${order.anio || 'N/A'}) con placa ${order.placa}`;
    const quoteItemsText = itemsToAnalyze.length > 0 
      ? itemsToAnalyze.map(item => `- ${item.descripcion} (Cantidad: ${item.cantidad}, Precio: $${item.precio})`).join('\n')
      : "No hay ítems específicos de cotización vinculados.";

    const systemPrompt = `Actúas como el redactor de informes de un taller automotriz. Tu tarea es redactar un informe automotriz (NO un informe técnico ni un peritaje) a partir de los datos del vehículo y los trabajos/cotizaciones seleccionados. El informe es un documento profesional para presentar al cliente o a una aseguradora.
Debes responder ESTRICTAMENTE en formato JSON válido que encaje exactamente con el siguiente esquema. No agregues introducciones, explicaciones ni formato markdown en la respuesta, solo el objeto JSON limpio.

REGLA MÁS IMPORTANTE — NO INVENTAR HALLAZGOS: nunca inventes ni asumas hallazgos, síntomas, mediciones, piezas o trabajos que no estén en los ítems cotizados o en las observaciones del administrador. No agregues un ítem, sistema o problema que no haya sido cotizado. Los campos "objeto", "descripcion_ingreso", "hallazgo", "alcance" y "conclusion" deben basarse ÚNICAMENTE en los datos dados — no en suposiciones.

EXCEPCIÓN — "hallazgo", "causas" y "riesgos" SÍ pueden explicarse con conocimiento automotriz general: para estos campos de cada diagnóstico, usa tu conocimiento automotriz general para explicar con detalle qué implica la falla o el ítem descrito, cómo funciona el componente y por qué importa, tal como lo haría un mecánico experimentado explicándole al cliente, aunque ese detalle exacto no esté en la cotización (ejemplo: para "amortiguadores rotos" el hallazgo puede explicar qué función cumple el amortiguador, qué significa que esté roto y cómo afecta la conducción, no solo repetir la descripción cotizada; la causa puede ser "desgaste por uso y kilometraje" y el riesgo "ruidos e inestabilidad al conducir", sin que esa causa/riesgo exacta haya sido dada). Sigue siendo coherente con el ítem descrito — no inventes hallazgos, causas o riesgos de un sistema distinto al mencionado, ni datos específicos de este vehículo en particular (mediciones exactas, marcas de repuesto, fechas, kilometrajes de cambio anteriores) que no te hayan dado — puedes explicar EN GENERAL cómo funciona y por qué falla ese tipo de componente, pero sin afirmar cifras o hechos puntuales de este vehículo que no se te dieron. "hallazgo" debe tener 4 a 6 frases con una explicación completa (no una sola línea seca ni un resumen apretado). Escribe 2 a 4 causas y 2 a 4 riesgos por diagnóstico, cada una en una frase completa y no solo una palabra suelta; solo déjalos vacíos si el ítem realmente no tiene ninguna causa o riesgo aplicable (ej. mantenimiento de rutina sin falla).

REGLAS DE CONTENIDO:
- Puedes usar lenguaje técnico automotriz normal (nombres de sistemas, piezas, términos mecánicos habituales) — no es necesario simplificar en exceso ni evitar vocabulario técnico común. Lo que se evita es inventar datos puntuales y precisos que no te dieron (medidas exactas, números de pieza, marcas, fechas), no el vocabulario técnico en sí.
- NO incluyas precios ni valores en pesos en ningún texto del informe, salvo que las observaciones del administrador lo pidan explícitamente.
- No redactes firmas, secciones de notas ni de condiciones — esas partes no van en el JSON, el documento ya las maneja aparte.
- Si algún ítem cotizado describe un componente que está en buen estado (no requiere cambio), menciónalo explícitamente en su hallazgo (ej: "Bujías en buen estado, no requieren cambio").
- Si un trabajo aún no está confirmado con el cliente, márcalo con "pendiente_confirmar": true en ese diagnóstico — no inventes que ya fue aprobado.
- Los trabajos preventivos y correctivos van diferenciados en "alcance" mediante el campo "tipo".
- Si el reporte es para solicitar autorización de trabajos pendientes, redacta "objeto" y "conclusion" en futuro ("se realizará", "se requiere"), no en pasado.

ESTADO GENERAL DEL VEHÍCULO — elige uno para "estado_general" según lo que indiquen los ítems cotizados y las observaciones:
- "bueno": si no hay ítems que describan fallas o trabajos correctivos (todo es preventivo o está en buen estado). En este caso llena "inspeccion_sistemas" con una fila por cada ítem/sistema revisado y su resultado, y deja "diagnosticos" como un arreglo vacío.
- "con_hallazgos": si hay una o más fallas o trabajos correctivos, pero ninguno representa un riesgo grave o inminente. Llena "diagnosticos" normalmente y deja "inspeccion_sistemas" vacío.
- "critico": si algún hallazgo, por lo dado en los datos, representa un riesgo grave para la seguridad o el funcionamiento del vehículo si no se atiende de inmediato. Llena "diagnosticos" normalmente y usa "recomendacion_alerta" para advertir que se debe atender de inmediato o no operar el vehículo — solo basado en lo que los datos realmente indican, sin exagerar.

Esquema del JSON esperado:
{
  "objeto": "Una o dos frases explicando para qué es el informe.",
  "descripcion_ingreso": "Un párrafo breve que resuma por qué llegó el vehículo, incluyendo el kilometraje si está disponible en los datos.",
  "estado_general": "bueno" | "con_hallazgos" | "critico",
  "inspeccion_sistemas": [
    { "sistema": "Nombre del sistema o ítem revisado", "resultado": "Bueno / breve resultado" }
  ],
  "diagnosticos": [
    {
      "titulo": "Nombre del sistema o ítem (ej: Frenos, Dirección, etc.), tomado de los ítems cotizados",
      "hallazgo": "4 a 6 frases explicando con detalle lo que se encontró o el trabajo a realizar, cómo funciona el sistema/componente y qué implica para el vehículo. Puede usar vocabulario técnico automotriz normal. Parte de la descripción del ítem cotizado o las observaciones dadas y amplía con conocimiento automotriz general (ver EXCEPCIÓN arriba) — sin inventar datos puntuales específicos de este vehículo (medidas, marcas, fechas), sin precios.",
      "causas": ["2 a 4 causas probables típicas de este tipo de falla, cada una en frase completa, según conocimiento automotriz general (ver EXCEPCIÓN arriba); vacío solo si de verdad no aplica ninguna causa"],
      "riesgos": ["2 a 4 riesgos típicos de no atender esta falla, cada uno en frase completa, según conocimiento automotriz general (ver EXCEPCIÓN arriba); vacío solo si de verdad no aplica ningún riesgo"],
      "pendiente_confirmar": false
    }
  ],
  "alcance": [
    { "tipo": "Preventivo" o "Correctivo", "descripcion": "Descripción concisa y clara de la acción de mantenimiento o reparación realizada/cotizada, tomada del ítem cotizado, sin precios." }
  ],
  "conclusion": "Un resumen breve del estado del vehículo y lo que se va a hacer, sin agregar información no dada.",
  "recomendacion_alerta": "Solo cuando estado_general es 'critico': recomendación breve de no operar el vehículo o atenderlo de inmediato, basada solo en lo dado. Deja este campo como cadena vacía si estado_general no es 'critico'."
}`;

    const userPrompt = `Datos del Vehículo:
- Marca/Modelo: ${order.marca} ${order.modelo}
- Placa: ${order.placa}
- Cliente: ${order.cliente}
- Kilometraje: ${order.kilometraje || 'N/A'} KM
- Motivo de Ingreso: ${order.motivoIngreso || order.servicios || 'Mantenimiento General'}

Trabajos y Repuestos Cotizados Seleccionados:
${quoteItemsText}

Observaciones del Administrador a tener en cuenta para el enfoque de la IA:
${notes || 'Ninguna observación especial.'}

Genera el informe en español enfocado únicamente en los ítems seleccionados y en los datos del vehículo dados arriba, siguiendo el esquema JSON de manera estricta. No inventes hallazgos, ítems ni datos del vehículo que no estén aquí — pero sí puedes usar conocimiento automotriz general para las causas probables y los riesgos de cada diagnóstico, como se indicó en las instrucciones.`;

    const openRouterKey = process.env.OPENROUTER_API_KEY;
    if (!openRouterKey) {
      console.error("Missing OPENROUTER_API_KEY environmental variable.");
      return res.status(500).json({ error: "Falta configurar la variable de entorno OPENROUTER_API_KEY en el servidor." });
    }

    const result = await callOpenRouterWithFallback(openRouterKey, { systemPrompt, userPrompt, temperature: 0.3 });
    if (!result.ok) {
      console.error("OpenRouter API error:", result.error);
      return res.status(502).json({ error: "Error de OpenRouter API", details: result.error });
    }
    let contentText = result.content;
    // Strip markdown code fences
    contentText = contentText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();

    let reportJson;
    try {
      reportJson = JSON.parse(contentText);
    } catch (_) {
      // Try to extract the first { ... } block from the response
      const match = contentText.match(/\{[\s\S]*\}/);
      if (match) {
        try { reportJson = JSON.parse(match[0]); } catch (e2) { reportJson = null; }
      }
    }

    if (!reportJson) {
      console.error("Failed to parse AI content as JSON. Content:", contentText.slice(0, 500));
      return res.status(500).json({ error: "La IA no devolvió JSON válido", details: contentText.slice(0, 400) });
    }

    // Build the data structure for the PDF generator script
    const today = new Date().toLocaleDateString('es-CO');
    const pdfData = {
      output_filename: `Informe_Tecnico_${order.placa}_${Date.now()}.pdf`,
      datos_vehiculo: {
        marca_modelo: `${order.marca} ${order.modelo} ${order.anio || ''}`.trim(),
        placa: order.placa,
        cliente: order.cliente,
        fecha: today,
        motivo: order.motivoIngreso || order.servicios || 'Mantenimiento General y Diagnóstico',
        referencia: realQuote ? `COT-${realQuote.id}` : `ORD-${order.id}`,
        kilometraje: order.kilometraje || 'N/A'
      },
      objeto: reportJson.objeto,
      descripcion_ingreso: reportJson.descripcion_ingreso,
      estado_general: reportJson.estado_general || 'con_hallazgos',
      inspeccion_sistemas: reportJson.inspeccion_sistemas || [],
      diagnosticos: reportJson.diagnosticos || [],
      alcance: reportJson.alcance || [],
      conclusion: reportJson.conclusion,
      recomendacion_alerta: reportJson.recomendacion_alerta
    };

    // Save the AI report in its own collection (separate from technician reports)
    const newAiReport = {
      id: Date.now().toString(),
      orderId: order.id,
      fecha: new Date().toISOString(),
      contenido: reportJson
    };
    db.get('ai_reports').push(newAiReport).write();

    // Call the Python script to build the PDF using ReportLab
    console.log("Calling python generate_pdf.py with generated report...");
    const pyProcess = spawn('python3', [path.join(__dirname, 'generate_pdf.py')]);
    
    let stdoutData = "";
    let stderrData = "";
    
    pyProcess.stdout.on('data', (chunk) => {
      stdoutData += chunk.toString();
    });
    
    pyProcess.stderr.on('data', (chunk) => {
      stderrData += chunk.toString();
    });
    
    pyProcess.on('close', (code) => {
      if (code !== 0) {
        console.error("Python process exited with code:", code, stderrData);
        return res.status(500).json({ error: "El script de generación de PDF falló", details: stderrData });
      }
      try {
        const result = JSON.parse(stdoutData.trim());
        if (result.success && result.output) {
          const filePath = path.join(__dirname, result.output);
          res.download(filePath, result.output, (err) => {
            if (err) console.error("Error downloading PDF:", err);
            // Delete temporary file after sending
            fs.unlink(filePath, (unlinkErr) => {
              if (unlinkErr) console.error("Error deleting temp file:", unlinkErr);
            });
          });
        } else {
          res.status(500).json({ error: "Error en la salida del script de PDF", details: result.error });
        }
      } catch (parseErr) {
        res.status(500).json({ 
          error: "Error al interpretar la salida del script de PDF", 
          stdout: stdoutData, 
          details: parseErr.message 
        });
      }
    });

    pyProcess.stdin.write(JSON.stringify(pdfData, null, 2));
    pyProcess.stdin.end();

  } catch (error) {
    console.error("Internal Server Error in /api/generate-ai-report:", error);
    res.status(500).json({ error: "Error interno del servidor", details: error.message });
  }
});


// ── Sincronización de citas con la app de agendamiento ───────────────────
// Trae las citas de HOY (hora de Colombia) de la otra app y las refleja en el
// Kanban como órdenes en estado "Con Cita" (sin ingresar). Los técnicos las
// ven de inmediato; el admin solo las mueve de columna cuando llega el carro.
// El token vive en la variable de entorno CITAS_API_TOKEN y nunca se expone.
const CITAS_API_URL = (process.env.CITAS_API_URL || 'https://appcitas.up.railway.app').replace(/\/$/, '');
const CITAS_ACTIVAS = ['AGENDADA', 'CONFIRMADA', 'LLEGO'];
const CITAS_SYNC_MS = 10 * 60 * 1000;
const CITAS_DIAS_ADELANTE = 14; // cuántos días hacia adelante se traen las citas
const bogotaParts = () => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  return { fecha: `${p.year}-${p.month}-${p.day}`, hora: parseInt(p.hour, 10) % 24 };
};

// "Mazda 3 2018" / "tuson i35 2012" -> { marca, modelo, anio } (texto libre).
const parseVehiculo = (texto) => {
  const t = (texto || '').trim().replace(/\s+/g, ' ');
  if (!t) return { marca: '', modelo: '', anio: '' };
  const partes = t.split(' ');
  let anio = '';
  if (partes.length > 1 && /^(19|20)\d{2}$/.test(partes[partes.length - 1])) anio = partes.pop();
  const marcaRaw = partes.shift() || '';
  const marca = marcaRaw.charAt(0).toUpperCase() + marcaRaw.slice(1);
  return { marca, modelo: partes.join(' '), anio };
};

let lastCitasSync = { at: null, ok: null, creadas: 0, actualizadas: 0, eliminadas: 0, error: null };

async function syncCitas() {
  const token = process.env.CITAS_API_TOKEN;
  if (!token) throw new Error('Falta la variable de entorno CITAS_API_TOKEN');
  const { fecha: hoy } = bogotaParts();
  // Se traen las citas de hoy y de los próximos CITAS_DIAS_ADELANTE días, no solo
  // las de hoy: así aparecen en el Kanban apenas se agendan.
  const hasta = new Date(`${hoy}T12:00:00Z`);
  hasta.setUTCDate(hasta.getUTCDate() + CITAS_DIAS_ADELANTE);
  const hastaStr = hasta.toISOString().slice(0, 10);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let data;
  try {
    const res = await fetch(`${CITAS_API_URL}/api/citas?desde=${hoy}&hasta=${hastaStr}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal
    });
    if (!res.ok) throw new Error(`La app de citas respondió ${res.status}`);
    data = await res.json();
  } finally {
    clearTimeout(timeout);
  }
  const citas = Array.isArray(data?.citas) ? data.citas : [];
  const db = router.db;
  let creadas = 0, actualizadas = 0, eliminadas = 0;

  for (const c of citas) {
    const activa = CITAS_ACTIVAS.includes(c.estado);
    const existente = db.get('orders').find(o => o.citaId != null && String(o.citaId) === String(c.id)).value();
    const { marca, modelo, anio } = parseVehiculo(c.vehiculo);

    if (!existente) {
      if (!activa) continue;
      // El bot a veces registra dos veces la misma cita (mismo vehículo y día,
      // con el nombre escrito distinto): no se crea una segunda tarjeta.
      const placaCita = (c.placa || '').toUpperCase();
      const duplicada = placaCita && db.get('orders').some(o => o.estado === 'Con Cita' && o.citaId != null && (o.placa || '').toUpperCase() === placaCita && o.citaFecha === c.fecha).value();
      if (duplicada) continue;
      db.get('orders').insert({
        placa: (c.placa || '').toUpperCase(),
        cliente: c.cliente || '',
        telefono: c.telefono || '',
        marca, modelo, anio,
        servicios: c.servicio_nombre || c.servicio || '',
        notas: c.notas || '',
        estado: 'Con Cita',
        fecha: new Date().toISOString(),
        fotos: [],
        citaId: c.id, citaFecha: c.fecha, citaHora: c.hora, citaEstado: c.estado,
        citaOrigen: c.origen || '', vehiculoTexto: c.vehiculo || '',
      }).write();
      creadas++;
      try { audit.registrar('ORDEN_CREADA', { origen: 'sync-citas', orden: auditOrden(db.get('orders').last().value()) }); } catch {}
    } else if (existente.estado === 'Con Cita') {
      // Aún sin ingresar al taller: se mantiene al día con la cita.
      if (!activa) {
        try { audit.registrar('ORDEN_ELIMINADA', { origen: 'sync-citas (cita ya no activa)', orden: auditOrden(existente), copia: auditSnapshotOrden(existente.id) }); } catch {}
        db.get('orders').remove(o => o.id === existente.id).write();
        eliminadas++;
      } else {
        // Solo se completan campos vacíos (no se pisa lo que el admin editó).
        const cambios = {};
        const llenar = (k, v) => { if (v && !existente[k]) cambios[k] = v; };
        llenar('placa', (c.placa || '').toUpperCase()); llenar('cliente', c.cliente); llenar('telefono', c.telefono);
        llenar('marca', marca); llenar('modelo', modelo); llenar('anio', anio); llenar('notas', c.notas);
        if (existente.citaHora !== c.hora) cambios.citaHora = c.hora;
        if (existente.citaEstado !== c.estado) cambios.citaEstado = c.estado;
        if (Object.keys(cambios).length) {
          db.get('orders').find(o => o.id === existente.id).assign(cambios).write();
          actualizadas++;
        }
      }
    }
    // Si la orden ya fue activada (otra columna), no se toca.
  }

  // Citas que ya no vienen de la app de citas (borradas o movidas fuera del
  // rango) y siguen "Con Cita" sin ingresar: se quitan para no dejar fantasmas.
  const idsVigentes = new Set(citas.map(c => String(c.id)));
  const huerfanas = db.get('orders').filter(o =>
    o.estado === 'Con Cita' && o.citaId != null && !idsVigentes.has(String(o.citaId)) &&
    o.citaFecha && o.citaFecha >= hoy && o.citaFecha <= hastaStr
  ).value();
  for (const o of huerfanas) {
    const tieneReporte = db.get('reports').some(r => String(r.orderId) === String(o.id)).value();
    if (!tieneReporte) {
      try { audit.registrar('ORDEN_ELIMINADA', { origen: 'sync-citas (cita ya no existe en la app de citas)', orden: auditOrden(o), copia: auditSnapshotOrden(o.id) }); } catch {}
      db.get('orders').remove(x => x.id === o.id).write(); eliminadas++;
    }
  }

  // Citas de días anteriores que nunca se atendieron (y sin revisión
  // subida) se limpian solas para no acumularse en la columna.
  const viejas = db.get('orders').filter(o => o.estado === 'Con Cita' && o.citaFecha && o.citaFecha < hoy).value();
  for (const o of viejas) {
    const tieneReporte = db.get('reports').some(r => String(r.orderId) === String(o.id)).value();
    if (!tieneReporte) {
      try { audit.registrar('ORDEN_ELIMINADA', { origen: 'sync-citas (cita de un día anterior sin atender)', orden: auditOrden(o), copia: auditSnapshotOrden(o.id) }); } catch {}
      db.get('orders').remove(x => x.id === o.id).write(); eliminadas++;
    }
  }
  return { fecha: hoy, hasta: hastaStr, total: citas.length, creadas, actualizadas, eliminadas };
}

async function runCitasSync() {
  try {
    const r = await syncCitas();
    lastCitasSync = { at: new Date().toISOString(), ok: true, ...r, error: null };
    if (r.creadas || r.actualizadas || r.eliminadas) console.log('Sync citas:', JSON.stringify(r));
    return lastCitasSync;
  } catch (e) {
    lastCitasSync = { ...lastCitasSync, at: new Date().toISOString(), ok: false, error: e.message };
    console.error('Sync citas falló:', e.message);
    return lastCitasSync;
  }
}

// Búsqueda liviana de órdenes por placa (o cliente): devuelve solo un resumen,
// SIN fotos ni cotizaciones, para poder encontrar una orden sin cargar el
// Kanban completo (que arrastra todas las fotos en base64).
server.get('/api/buscar-ordenes', (req, res) => {
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9ñ]/g, '');
  const q = norm(req.query.q);
  if (q.length < 2) return res.json([]);
  const db = router.db;
  const reports = db.get('reports').value() || [];
  const out = (db.get('orders').value() || [])
    .filter(o => norm(o.placa).includes(q) || norm(o.cliente).includes(q))
    .sort((x, y) => Number(y.id) - Number(x.id))
    .slice(0, 15)
    .map(o => ({
      id: o.id, placa: o.placa || '', marca: o.marca || '', modelo: o.modelo || '', anio: o.anio || '',
      cliente: o.cliente || '', estado: o.estado || '', fecha: o.fecha || o.createdAt || null,
      conReporte: reports.some(r => String(r.orderId) === String(o.id)),
    }));
  res.json(out);
});

// Orden SIN fotos (con sus reportes y cotizaciones) y, aparte, solo las fotos.
// Las fotos en base64 pueden pesar varios MB por orden; así la pantalla de
// detalle puede mostrar el reporte y la cotización de inmediato y traer las
// fotos después, sin bloquear la carga con internet lento.
// Lista de órdenes SOLO con texto: igual que /orders?_embed=reports&_embed=quotes
// pero sin `fotos` (la parte pesada, MB por orden). Agrega fotosCount y
// fotosTipos (p. ej. ['escaner','pernos']) para saber qué fotos hay sin traerlas.
server.get('/api/orders-resumen', (req, res) => {
  const db = router.db;
  const agrupar = (arr) => {
    const m = new Map();
    for (const x of arr || []) {
      const k = String(x.orderId);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
    return m;
  };
  const reports = agrupar(db.get('reports').value());
  const quotes = agrupar(db.get('quotes').value());
  const out = (db.get('orders').value() || []).map(o => {
    const { fotos, ...resto } = o;
    const lista = Array.isArray(fotos) ? fotos : [];
    return {
      ...resto,
      fotosCount: lista.length,
      fotosTipos: [...new Set(lista.map(f => f && typeof f === 'object' ? f.tipo : null).filter(Boolean))],
      reports: reports.get(String(o.id)) || [],
      quotes: quotes.get(String(o.id)) || [],
    };
  });
  res.json(out);
});

// ───────────────────────── Asesor (Ayvens) ─────────────────────────
// El asesor ve las órdenes ACTIVAS de Ayvens y propone cambios (datos del
// vehículo, ítems nuevos o editados de la cotización). Cada propuesta es una
// solicitud "pendiente" que NO toca la orden hasta que el admin la aprueba; al
// aprobarla se aplica y se guarda una copia (snapshot) de la cotización, que es
// la "última versión aprobada" desde la que el asesor descarga el PDF.
// La colección `asesor_solicitudes` se crea al guardar la primera solicitud
// (nunca al arrancar el servidor).
const ASESOR_CAMPOS = ['placa', 'marca', 'modelo', 'anio', 'kilometraje'];
const esAyvens = (c) => /(ald|ayvens)/i.test(c || '');
const ordenActivaAyvens = (o) => !!o && o.estado !== 'Entregado' && o.estado !== 'Con Cita' && esAyvens(o.cliente);
// En Ayvens el asesor va en el nombre del cliente ("Ayvens Asesor Saul",
// "Ayvens Asesora Paola"...): cada asesor solo ve las órdenes con su nombre
// (sin importar tildes ni mayúsculas).
const sinTildes = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const esDelAsesor = (o, asesor) => { const a = sinTildes(asesor); return !!a && sinTildes(o.cliente).includes(a); };
const solCol = () => {
  const db = router.db;
  if (!db.has('asesor_solicitudes').value()) db.set('asesor_solicitudes', []).write();
  return db.get('asesor_solicitudes');
};
const solLeer = () => (router.db.has('asesor_solicitudes').value() ? router.db.get('asesor_solicitudes').value() : []);
const valorLinea = (it) => (Number(it.precio) || 0) * (Number(it.cantidad) || 0) * (it.aplicaIva ? 1.19 : 1);
// Misma regla que el resto de la app: cotización real = slot 1 (o la más reciente que no sea el borrador slot 2).
const cotizacionReal = (orderId) => {
  const qs = (router.db.get('quotes').value() || []).filter(q => String(q.orderId) === String(orderId))
    .sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
  return qs.find(q => q.slot === 1) || qs.find(q => q.slot !== 2) || null;
};
const limpiarItem = (it) => ({
  descripcion: String(it.descripcion || '').trim(),
  cantidad: Number(it.cantidad) > 0 ? Number(it.cantidad) : 1,
  precio: Math.max(0, Number(it.precio) || 0),
  aplicaIva: !!it.aplicaIva,
});
const resumenSolicitud = (s) => { const { snapshot, ...resto } = s; return resto; };

// Cuando el admin borra un ítem de la cotización (o borra la orden), los cambios del
// asesor ligados a eso se eliminan de TODAS partes (historial, solicitudes de la
// orden y panel del admin). `quitadas` = descripciones (sin tildes) de los ítems que
// ya no están; null = la orden se borró completa.
function podarSolicitudes(orderId, quitadas) {
  const todas = solLeer();
  if (!todas.some(s => String(s.orderId) === String(orderId))) return;
  const ordenExiste = !!router.db.get('orders').find(o => String(o.id) === String(orderId)).value();
  const restantes = [];
  let hubo = false;
  for (const s of todas) {
    if (String(s.orderId) !== String(orderId)) { restantes.push(s); continue; }
    if (!ordenExiste) { hubo = true; continue; } // la orden ya no existe: se va todo lo suyo
    if (!quitadas || s.estado === 'rechazada') { restantes.push(s); continue; }
    const originales = s.items || [];
    const items = originales.filter(c => {
      const afectado = quitadas.has(sinTildes(c.descripcion)) || quitadas.has(sinTildes(c.despues?.descripcion));
      // Un ítem NUEVO pendiente no depende de ningún ítem existente.
      return !afectado || (s.estado === 'pendiente' && c.tipo === 'nuevo');
    });
    if (items.length === originales.length) { restantes.push(s); continue; }
    hubo = true;
    if (items.length === 0 && !Object.keys(s.vehiculo || {}).length) continue; // quedó vacía: se elimina
    restantes.push({ ...s, items, totalDelta: items.reduce((t, c) => t + c.delta, 0) });
  }
  if (hubo) router.db.set('asesor_solicitudes', restantes).write();
}
// Se dispara solo cuando el admin guarda la cotización REAL con menos ítems que antes
// (un borrado), no cuando solo edita valores, ni con el borrador privado (slot 2).
server.use('/quotes', (req, res, next) => {
  try {
    if (!['PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const id = req.path.split('/').filter(Boolean)[0];
    const q = id ? router.db.get('quotes').find(x => String(x.id) === String(id)).value() : null;
    if (!q || q.slot === 2) return next();
    const real = cotizacionReal(q.orderId);
    if (!real || real.id !== q.id) return next();
    const antes = (q.items || []).map(i => sinTildes(i.descripcion));
    res.on('finish', () => {
      try {
        if (res.statusCode >= 400) return;
        const ahora = router.db.get('quotes').find(x => String(x.id) === String(id)).value();
        const vigentes = new Set((ahora?.items || []).map(i => sinTildes(i.descripcion)));
        const hubo = !ahora || (ahora.items || []).length < antes.length;
        const quitadas = new Set(antes.filter(d => !vigentes.has(d)));
        if (hubo && quitadas.size) podarSolicitudes(q.orderId, quitadas);
      } catch (e) { console.error('Poda de solicitudes falló:', e.message); }
    });
  } catch (e) { console.error(e.message); }
  next();
});
server.use('/orders', (req, res, next) => {
  if (req.method === 'DELETE') {
    const id = req.path.split('/').filter(Boolean)[0];
    if (id) res.on('finish', () => { try { if (res.statusCode < 400) podarSolicitudes(id, null); } catch (e) { console.error(e.message); } });
  }
  next();
});

server.get('/api/asesor/ordenes', (req, res) => {
  const asesor = String(req.query.asesor || '').trim();
  if (!asesor) return res.status(400).json({ error: 'Falta el nombre del asesor' });
  const db = router.db;
  const sols = solLeer();
  const out = (db.get('orders').value() || []).filter(o => ordenActivaAyvens(o) && esDelAsesor(o, asesor)).map(o => {
    const { fotos, ...resto } = o;
    const q = cotizacionReal(o.id);
    const items = q?.items || [];
    const delOrden = sols.filter(s => String(s.orderId) === String(o.id));
    return {
      ...resto, quotes: undefined, reports: undefined,
      items,
      total: items.reduce((s, it) => s + valorLinea(it), 0),
      pendientes: delOrden.filter(s => s.estado === 'pendiente').length,
      aprobada: delOrden.some(s => s.estado === 'aprobada'),
    };
  }).sort((a, b) => new Date(b.fecha || 0) - new Date(a.fecha || 0));
  res.json(out);
});

server.get('/api/asesor/solicitudes', (req, res) => {
  const { estado, orderId, asesor, vigentes } = req.query;
  let out = solLeer()
    .filter(s => (!estado || s.estado === estado) && (!orderId || String(s.orderId) === String(orderId)) && (!asesor || s.asesor === asesor))
    .sort((a, b) => new Date(b.creada) - new Date(a.creada))
    .map(resumenSolicitud);

  // vigentes=1 (historial del asesor): solo cuentan los cambios cuyo ítem SIGUE en
  // la cotización de la orden. Si el admin borra el ítem (o la orden), desaparece
  // de la lista y deja de sumar en los totales.
  if (vigentes === '1') {
    const cache = new Map();
    const descripcionesVivas = (id) => {
      if (!cache.has(id)) {
        const existe = router.db.get('orders').find(x => String(x.id) === String(id)).value();
        cache.set(id, existe ? new Set((cotizacionReal(id)?.items || []).map(i => sinTildes(i.descripcion))) : null);
      }
      return cache.get(id);
    };
    out = out.map(s => {
      const vivas = descripcionesVivas(s.orderId);
      const items = vivas ? (s.items || []).filter(c => vivas.has(sinTildes(c.descripcion)) || vivas.has(sinTildes(c.despues?.descripcion))) : [];
      return { ...s, items, totalDelta: items.reduce((t, c) => t + c.delta, 0) };
    }).filter(s => s.items.length > 0);
  }
  res.json(out);
});

server.post('/api/asesor/solicitudes', (req, res) => {
  try {
    const { orderId, asesor, vehiculo = {}, items = [] } = req.body || {};
    const db = router.db;
    const orden = db.get('orders').find(o => String(o.id) === String(orderId)).value();
    if (!orden) return res.status(404).json({ error: 'Orden no encontrada' });
    if (!ordenActivaAyvens(orden) || !esDelAsesor(orden, asesor)) return res.status(403).json({ error: 'Solo se pueden proponer cambios en tus órdenes activas de Ayvens' });

    // Los cambios se calculan aquí contra lo que hay HOY en la orden y la cotización.
    const cambiosVeh = {};
    ASESOR_CAMPOS.forEach(k => {
      if (!(k in vehiculo)) return;
      let nuevo = String(vehiculo[k] ?? '').trim();
      if (k === 'placa') nuevo = nuevo.toUpperCase();
      if (k === 'kilometraje') nuevo = nuevo.replace(/\D/g, '');
      const antes = String(orden[k] ?? '').trim();
      if (nuevo !== antes) cambiosVeh[k] = { antes, despues: nuevo };
    });
    if (cambiosVeh.placa && !cambiosVeh.placa.despues) return res.status(400).json({ error: 'La placa no puede quedar vacía' });

    const actual = cotizacionReal(orden.id)?.items || [];
    const cambiosItems = [];
    for (const raw of Array.isArray(items) ? items : []) {
      const despues = limpiarItem(raw);
      if (raw.idx === null || raw.idx === undefined) {
        if (!despues.descripcion) return res.status(400).json({ error: 'Cada ítem nuevo necesita una descripción' });
        cambiosItems.push({ tipo: 'nuevo', idx: null, descripcion: despues.descripcion, antes: null, despues, valorAntes: 0, valorDespues: valorLinea(despues), delta: valorLinea(despues) });
      } else {
        const base = actual[Number(raw.idx)];
        if (!base) return res.status(409).json({ error: 'La cotización cambió; recarga la orden e inténtalo de nuevo' });
        const antes = limpiarItem(base);
        if (!despues.descripcion) despues.descripcion = antes.descripcion;
        const igual = antes.descripcion === despues.descripcion && antes.cantidad === despues.cantidad && antes.precio === despues.precio && antes.aplicaIva === despues.aplicaIva;
        if (igual) continue;
        const va = valorLinea(antes), vd = valorLinea(despues);
        cambiosItems.push({ tipo: 'editado', idx: Number(raw.idx), descripcion: antes.descripcion, antes, despues, valorAntes: va, valorDespues: vd, delta: vd - va });
      }
    }
    if (!Object.keys(cambiosVeh).length && !cambiosItems.length) return res.status(400).json({ error: 'No hay cambios para enviar' });

    const sol = solCol().insert({
      orderId: orden.id, placa: orden.placa || '', asesor: String(asesor || ''),
      creada: new Date().toISOString(), estado: 'pendiente',
      vehiculo: cambiosVeh, items: cambiosItems,
      totalDelta: cambiosItems.reduce((s, c) => s + c.delta, 0),
    }).write();
    res.status(201).json(resumenSolicitud(sol));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

server.post('/api/asesor/solicitudes/:id/aprobar', (req, res) => {
  try {
    const db = router.db;
    const sol = solLeer().find(s => String(s.id) === String(req.params.id));
    if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada' });
    if (sol.estado !== 'pendiente') return res.status(409).json({ error: 'Esta solicitud ya fue resuelta' });
    const orden = db.get('orders').find(o => String(o.id) === String(sol.orderId)).value();
    if (!orden) return res.status(404).json({ error: 'La orden ya no existe' });

    // 1) Calcular la nueva lista de ítems ANTES de escribir nada (si algo no cuadra, no se aplica nada).
    let quote = cotizacionReal(orden.id);
    const nuevos = (quote?.items || []).map(it => ({ ...it }));
    for (const c of sol.items || []) {
      if (c.tipo === 'nuevo') { nuevos.push({ ...c.despues }); continue; }
      let i = (nuevos[c.idx] && nuevos[c.idx].descripcion === c.antes.descripcion) ? c.idx : nuevos.findIndex(it => it.descripcion === c.antes.descripcion);
      if (i < 0) return res.status(409).json({ error: `La cotización cambió y no se encontró el ítem "${c.antes.descripcion}". Rechaza la solicitud para que el asesor la repita.` });
      nuevos[i] = { ...nuevos[i], ...c.despues };
    }

    // 2) Aplicar al vehículo y a la cotización real.
    const camposVeh = {};
    Object.entries(sol.vehiculo || {}).forEach(([k, v]) => { camposVeh[k] = v.despues; });
    if (Object.keys(camposVeh).length) db.get('orders').find(o => o.id === orden.id).assign(camposVeh).write();
    if ((sol.items || []).length) {
      if (quote) db.get('quotes').find(q => q.id === quote.id).assign({ items: nuevos }).write();
      else db.get('quotes').insert({ orderId: orden.id, slot: 1, items: nuevos, fecha: new Date().toISOString(), autorizada: false }).write();
    }

    // 3) Marcar aprobada y guardar la versión aprobada de la cotización.
    const itemsAprobados = ((sol.items || []).length ? nuevos : (cotizacionReal(orden.id)?.items || [])).map(it => ({ ...it }));
    solCol().find(s => s.id === sol.id).assign({
      estado: 'aprobada', resuelta: new Date().toISOString(),
      snapshot: { items: itemsAprobados, total: itemsAprobados.reduce((s, it) => s + valorLinea(it), 0) },
    }).write();
    try { audit.registrar('COTIZACION_EDITADA', { origen: 'aprobacion-asesor', solicitudId: sol.id, ordenId: orden.id, tipo: 'real', nItems: itemsAprobados.length, total: auditTotal(itemsAprobados), items: auditItems(itemsAprobados), totalAntes: auditTotal(quote?.items) }); } catch {}
    res.json(resumenSolicitud(solLeer().find(s => s.id === sol.id)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

server.post('/api/asesor/solicitudes/:id/rechazar', (req, res) => {
  try {
    const sol = solLeer().find(s => String(s.id) === String(req.params.id));
    if (!sol) return res.status(404).json({ error: 'Solicitud no encontrada' });
    if (sol.estado !== 'pendiente') return res.status(409).json({ error: 'Esta solicitud ya fue resuelta' });
    solCol().find(s => s.id === sol.id).assign({ estado: 'rechazada', resuelta: new Date().toISOString(), notaAdmin: String(req.body?.nota || '') }).write();
    res.json(resumenSolicitud(solLeer().find(s => s.id === sol.id)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Última versión aprobada de la cotización de una orden (para el PDF del asesor).
server.get('/api/asesor/ordenes/:id/cotizacion-aprobada', (req, res) => {
  const orden = router.db.get('orders').find(o => String(o.id) === String(req.params.id)).value();
  if (!orden || !esAyvens(orden.cliente)) return res.status(404).json({ error: 'Orden no encontrada' });
  const ultima = solLeer().filter(s => String(s.orderId) === String(orden.id) && s.estado === 'aprobada' && s.snapshot)
    .sort((a, b) => new Date(b.resuelta) - new Date(a.resuelta))[0];
  if (!ultima) return res.status(404).json({ error: 'Esta orden aún no tiene una versión aprobada' });
  const { fotos, ...datos } = orden;
  // La cotización de la orden solo contiene lo que el admin hizo o aprobó (las
  // propuestas pendientes nunca la tocan), así que el PDF sale de la versión
  // vigente: si el admin borra o corrige un ítem después, el PDF lo refleja.
  const vigente = cotizacionReal(orden.id)?.items;
  res.json({ orden: datos, items: Array.isArray(vigente) ? vigente : ultima.snapshot.items, aprobadaEn: ultima.resuelta });
});

// Órdenes de una flota (ald = ALD/Ayvens, cn = Consult Networks): el servidor
// filtra por cliente, así el portal no recibe las órdenes de otros clientes, y
// van sin fotos (con reportes y cotizaciones).
server.get('/api/flota/orders', (req, res) => {
  const IS_ALD = (c) => /(ald|ayvens)/i.test(c || '');
  const IS_CN = (c) => /consult.?networks/i.test(c || '');
  const empresa = req.query.empresa;
  const db = router.db;
  const agrupar = (arr) => {
    const m = new Map();
    for (const x of arr || []) {
      const k = String(x.orderId);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(x);
    }
    return m;
  };
  const reports = agrupar(db.get('reports').value());
  const quotes = agrupar(db.get('quotes').value());
  const out = (db.get('orders').value() || [])
    .filter(o => empresa === 'ald' ? IS_ALD(o.cliente) : empresa === 'cn' ? IS_CN(o.cliente) : (IS_ALD(o.cliente) || IS_CN(o.cliente)))
    .map(o => {
      const { fotos, ...resto } = o;
      return { ...resto, fotosCount: Array.isArray(fotos) ? fotos.length : 0, reports: reports.get(String(o.id)) || [], quotes: quotes.get(String(o.id)) || [] };
    });
  res.json(out);
});

server.get('/api/orders/:id/ligero', (req, res) => {
  const db = router.db;
  const o = db.get('orders').find(x => String(x.id) === String(req.params.id)).value();
  if (!o) return res.status(404).json({ error: 'Orden no encontrada' });
  const { fotos, reports: _r, quotes: _q, ...resto } = o;
  res.json({
    ...resto,
    fotos: [],
    fotosCount: Array.isArray(fotos) ? fotos.length : 0,
    reports: (db.get('reports').value() || []).filter(r => String(r.orderId) === String(o.id)),
    quotes: (db.get('quotes').value() || []).filter(q => String(q.orderId) === String(o.id)),
  });
});
server.get('/api/orders/:id/fotos', (req, res) => {
  const o = router.db.get('orders').find(x => String(x.id) === String(req.params.id)).value();
  if (!o) return res.status(404).json({ error: 'Orden no encontrada' });
  res.json(Array.isArray(o.fotos) ? o.fotos : []);
});

server.post('/api/sync-citas', async (req, res) => {
  const r = await runCitasSync();
  res.status(r.ok ? 200 : 502).json(r);
});
server.get('/api/sync-citas/status', (req, res) => res.json(lastCitasSync));

// Consulta automática: desde las 5:00 a. m. hasta las 9:00 p. m. (hora de
// Colombia) cada 10 minutos, así las citas que entran durante el día
// también aparecen. No se sincroniza al arrancar el servidor.
if (process.env.CITAS_API_TOKEN) {
  setInterval(() => {
    const { hora } = bogotaParts();
    if (hora >= 5 && hora < 21) runCitasSync();
  }, CITAS_SYNC_MS);
  console.log(`Sync de citas activo (cada ${CITAS_SYNC_MS / 60000} min, 5:00–21:00 Bogotá) -> ${CITAS_API_URL}`);
} else {
  console.warn('CITAS_API_TOKEN no configurado: la sincronización de citas está desactivada.');
}

// API con llave para un agente de IA (ver agent.js y ../API_AGENTE_IA.md).
// Si algo falla al activarla, el resto del servidor sigue funcionando.
try {
  require('./agent')(server, { router, audit, cotizacionReal, podarSolicitudes });
} catch (e) {
  console.error('No se pudo activar la API del agente:', e.message);
}

server.use(router);

const port = process.env.PORT || 3000;
server.listen(port, () => {
  console.log(`JSON Server is running on port ${port}`);
  console.log(`Using database at ${dbFile}`);
});
