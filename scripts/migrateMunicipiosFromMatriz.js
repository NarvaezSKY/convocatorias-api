import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import mongoose from 'mongoose';

import { Convocatoria } from '../models/Convocatoria.js';
import {
  createConvocatoria,
  updateConvocatoria,
} from '../convocatorias/services/convocatoria.service.js';
import { googleSheetsClient } from '../libs/google/googleSheetsAPIClient.plugin.js';
import { SPREAD_SHEET_ID, SHEET_NAME } from '../config/token.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const XLSX_PATH = path.join(__dirname, '..', 'matrizproyectos.xlsx');
const BACKUP_DIR = path.join(__dirname, 'backups');
const BENEFICIARIOS_SHEET =
  process.env.SHEET_NAME_BENEFICIARIOS_MUNICIPIO || 'BeneficiariosPorMunicipio';
const DEPARTAMENTO = 'Cauca';
const MODE = process.argv.includes('--apply')
  ? 'apply'
  : process.argv.includes('--verify')
    ? 'verify'
    : 'dry-run';

// Nombres DIVIPOLA de Cauca con los mismos overrides del front (colombiaLocations.ts).
const CANONICAL_CAUCA = [
  'Almaguer',
  'Argelia',
  'Balboa',
  'Bolívar',
  'Buenos Aires',
  'Cajibío',
  'Caldono',
  'Caloto',
  'Corinto',
  'El Tambo',
  'Florencia',
  'Guachené',
  'Guapi',
  'Inzá',
  'Jambaló',
  'La Sierra',
  'La Vega',
  'López De Micay',
  'Mercaderes',
  'Miranda',
  'Morales',
  'Padilla',
  'Páez',
  'Patia (El Bordo)',
  'Piamonte',
  'Piendamó – Tunía',
  'Popayán',
  'Puerto Tejada',
  'Puracé',
  'Rosas',
  'San Sebastián',
  'Santa Rosa',
  'Santander De Quilichao',
  'Silvia',
  'Sotará Paispamba',
  'Suárez',
  'Sucre',
  'Timbío',
  'Timbiquí',
  'Toribío',
  'Totoró',
  'Villa Rica',
];

const ALIASES = {
  'purace (coconuco)': 'Puracé',
  'tmbio': 'Timbío',
  'piendamo': 'Piendamó – Tunía',
  'piendamo tunia': 'Piendamó – Tunía',
  'patia': 'Patia (El Bordo)',
  'patia el bordo': 'Patia (El Bordo)',
  'sotara': 'Sotará Paispamba',
};

const normalize = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[–—‐-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const canonicalByKey = new Map(
  CANONICAL_CAUCA.map((name) => [normalize(name), name]),
);

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toNumber = (value) => {
  const raw =
    value && typeof value === 'object'
      ? value.result ?? value.text ?? ''
      : value;
  const parsed = Number(String(raw ?? '').replace(/\D/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
};

const toStored = (base) => `${base} (${DEPARTAMENTO})`;

const canonicalBase = (raw) => {
  const token = String(raw ?? '')
    .replace(/\s*\(Cauca\)\s*$/i, '')
    .trim();
  const key = normalize(token);
  if (ALIASES[key]) return ALIASES[key];
  if (canonicalByKey.has(key)) return canonicalByKey.get(key);
  throw new Error(`Municipio no reconocido: ${JSON.stringify(raw)}`);
};

const canonicalizeMunicipio = (raw) => toStored(canonicalBase(raw));

const parseMunicipios = (raw) => {
  const parts = String(raw ?? '')
    .replace(/\s+y\s+/gi, ',')
    .split(/[,;\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const result = [];
  const seen = new Set();
  for (const part of parts) {
    const canon = canonicalizeMunicipio(part);
    const key = normalize(canon);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(canon);
    }
  }
  return result;
};

const sameArray = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((item, index) => item === b[index]);

const sameBeneficiarios = (a, b) => {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  return (
    left.length === right.length &&
    left.every((item, index) =>
      item.municipio === right[index].municipio &&
      toNumber(item.directos) === toNumber(right[index].directos) &&
      toNumber(item.indirectos) === toNumber(right[index].indirectos)
    )
  );
};

const readExcelRows = async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(XLSX_PATH);
  const sheet = workbook.worksheets[0];
  const rows = [];
  // La columna E tiene celdas combinadas por proyecto; ExcelJS repite el valor
  // en las filas de rubros. Se procesa la primera fila de cada combinación y
  // también las filas sueltas (sin combinar), como PITTE_2025_311_73.
  const mergeStartRows = new Set(
    sheet.model.merges
      .filter((range) => /^E\d+:E\d+$/.test(range))
      .map((range) => Number(range.split(':')[0].slice(1))),
  );

  let previousCode = '';
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const code = String(sheet.getCell(rowNumber, 5).value ?? '').trim();
    if (!code || (code === previousCode && !mergeStartRows.has(rowNumber))) continue;
    previousCode = code;

    rows.push({
      rowNumber,
      code,
      codeKey: code.toUpperCase(),
      centerCode: String(sheet.getCell(rowNumber, 2).value ?? '').trim(),
      centerName: String(sheet.getCell(rowNumber, 3).value ?? '').trim(),
      nombre: String(sheet.getCell(rowNumber, 6).value ?? '').trim(),
      municipiosRaw: String(sheet.getCell(rowNumber, 8).value ?? '').trim(),
      montoEjecutado: toNumber(sheet.getCell(rowNumber, 9).value),
      montoTotal: toNumber(sheet.getCell(rowNumber, 10).value),
      municipios: parseMunicipios(sheet.getCell(rowNumber, 8).value),
    });
  }
  return rows;
};

const findMatches = async (code) => {
  const regex = new RegExp(`^\\s*${escapeRegex(code)}\\s*$`, 'i');
  return Convocatoria.find({ consecutivo: { $regex: regex } });
};

const resolveTarget = (row, matches) => {
  if (row.codeKey === 'NACIONAL_2026_MASA MADRE') {
    return (
      matches.find((doc) =>
        String(doc.direccion_oficina_regional ?? '').includes(row.centerCode),
      ) || null
    );
  }
  if (row.codeKey === 'PA_TECNOPARQUE_2025_306_36') {
    return (
      matches.find((doc) => /Tecnoparque Nodo Cauca 2026/i.test(String(doc.nombre ?? ''))) ||
      null
    );
  }
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  throw new Error(`Consecutivo ambiguo ${row.code}: ${matches.length} documentos`);
};

const buildBeneficiarios = (doc, municipios) => {
  const previous = Array.isArray(doc?.beneficiariosPorMunicipio)
    ? doc.beneficiariosPorMunicipio
    : [];
  const counts = new Map();

  for (const item of previous) {
    const canon = canonicalizeMunicipio(item?.municipio);
    const key = normalize(canon);
    if (!counts.has(key)) {
      counts.set(key, {
        municipio: canon,
        directos: toNumber(item?.directos),
        indirectos: toNumber(item?.indirectos),
      });
    }
  }

  return municipios.map((municipio) => {
    const found = counts.get(normalize(municipio));
    return {
      municipio,
      directos: found?.directos ?? 0,
      indirectos: found?.indirectos ?? 0,
    };
  });
};

const buildPlans = async () => {
  const rows = await readExcelRows();
  const plans = [];

  for (const row of rows) {
    const matches = await findMatches(row.code);
    const doc = resolveTarget(row, matches);
    const shouldCreate =
      !doc && row.codeKey === 'NACIONAL_2026_MASA MADRE' && row.centerCode === '9113';

    if (!doc && !shouldCreate) {
      throw new Error(`Sin documento destino para ${row.code} (centro ${row.centerCode})`);
    }

    const beneficiarios = buildBeneficiarios(doc, row.municipios);
    const payload = {
      municipiosDeImpacto: row.municipios,
      departamentosDeImpacto: [DEPARTAMENTO],
      beneficiariosPorMunicipio: beneficiarios,
    };

    let crear = null;
    if (shouldCreate) {
      const existing9307 = matches.find((item) =>
        String(item.direccion_oficina_regional ?? '').includes('9307'),
      );
      crear = {
        ...payload,
        consecutivo: row.code,
        nombre: row.nombre,
        year: 2026,
        convocatoria: '1',
        direccion_oficina_regional: '9113 - CENTRO AGROPECUARIO',
        tipo_postulacion: 'NACIONAL',
        nuevo_estado: 'En ejecución',
        valor_solicitado: row.montoTotal,
        valor_aprobado: row.montoTotal,
      };
      plans.push({
        row,
        doc: null,
        matches,
        payload: crear,
        userId: String(existing9307?.user_id ?? ''),
        action: 'crear',
        changed: true,
        antes: [],
        despues: row.municipios,
      });
      continue;
    }

    const antes = (Array.isArray(doc.municipiosDeImpacto) ? doc.municipiosDeImpacto : [])
      .map(canonicalizeMunicipio);
    const changed =
      !sameArray(doc.municipiosDeImpacto, row.municipios) ||
      !sameArray(doc.departamentosDeImpacto, [DEPARTAMENTO]) ||
      !sameBeneficiarios(doc.beneficiariosPorMunicipio, beneficiarios);

    plans.push({
      row,
      doc,
      matches,
      payload,
      userId: null,
      action: changed ? 'actualizar' : 'sin cambios',
      changed,
      antes,
      despues: row.municipios,
    });
  }
  return plans;
};

const printPlans = (plans) => {
  for (const plan of plans) {
    const id = plan.doc ? String(plan.doc._id) : 'NUEVO';
    console.log(
      `\n[${plan.row.code}] fila ${plan.row.rowNumber} centro ${plan.row.centerCode} -> ${id} (${plan.action})`,
    );
    console.log(`  antes:  ${JSON.stringify(plan.antes)}`);
    console.log(`  despues: ${JSON.stringify(plan.despues)}`);
    if (plan.action === 'crear') {
      console.log(`  user_id: ${plan.userId || 'NO RESUELTO'}`);
      console.log(`  valores: ${plan.payload.valor_solicitado} / ${plan.payload.valor_aprobado}`);
    }
    if (plan.changed) {
      console.log(`  benef:  ${JSON.stringify(plan.payload.beneficiariosPorMunicipio)}`);
    }
  }
};

const writeBackup = async (plans) => {
  const ids = plans.filter((plan) => plan.doc).map((plan) => plan.doc._id);
  if (ids.length === 0) return;
  const docs = await Convocatoria.find({ _id: { $in: ids } }).lean();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(BACKUP_DIR, `matriz-municipios-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(docs, null, 2), 'utf8');
  console.log(`\nBackup: ${file} (${docs.length} documentos)`);
};

const applyPlans = async (plans) => {
  await writeBackup(plans);
  for (const plan of plans) {
    if (!plan.changed) continue;
    if (plan.action === 'crear') {
      if (!plan.userId) throw new Error(`Sin user_id para crear ${plan.row.code}`);
      const created = await createConvocatoria(plan.payload, plan.userId);
      console.log(`CREADO ${plan.row.code} centro ${plan.row.centerCode}: ${created._id}`);
    } else {
      const updated = await updateConvocatoria(String(plan.doc._id), plan.payload);
      console.log(
        `ACTUALIZADO ${plan.row.code} centro ${plan.row.centerCode}: ${updated._id}`,
      );
    }
  }
};

const readSheetRows = async (sheetName, range) => {
  const response = await googleSheetsClient.spreadsheets.values.get({
    spreadsheetId: SPREAD_SHEET_ID,
    range,
  });
  const values = response.data.values || [];
  const headers = values[0] || [];
  return values.slice(1).map((row, index) => ({ row: row, index: index + 2, headers }));
};

const verify = async (plans) => {
  const failures = [];
  const planesConId = [];

  for (const plan of plans) {
    let doc;
    if (plan.action === 'crear') {
      const matches = await findMatches(plan.row.code);
      doc = matches.find((item) =>
        String(item.direccion_oficina_regional ?? '').includes(plan.row.centerCode),
      );
    } else if (plan.doc) {
      doc = await Convocatoria.findById(plan.doc._id);
    }
    if (!doc) {
      failures.push(`Mongo: no se encontró ${plan.row.code} centro ${plan.row.centerCode}`);
      continue;
    }
    planesConId.push({ plan, doc });

    const expectedBenef = buildBeneficiarios(null, plan.row.municipios).map((item) => ({
      municipio: item.municipio,
      directos: 0,
      indirectos: 0,
    }));
    const realBenef = Array.isArray(doc.beneficiariosPorMunicipio)
      ? doc.beneficiariosPorMunicipio.map((item) => ({
          municipio: item.municipio,
          directos: toNumber(item.directos),
          indirectos: toNumber(item.indirectos),
        }))
      : [];

    if (!sameArray(doc.municipiosDeImpacto, plan.row.municipios)) {
      failures.push(
        `Mongo municipios ${plan.row.code}: ${JSON.stringify(doc.municipiosDeImpacto)} != ${JSON.stringify(plan.row.municipios)}`,
      );
    }
    if (!sameArray(doc.departamentosDeImpacto, [DEPARTAMENTO])) {
      failures.push(
        `Mongo departamentos ${plan.row.code}: ${JSON.stringify(doc.departamentosDeImpacto)}`,
      );
    }
    if (!sameBeneficiarios(realBenef, expectedBenef)) {
      // Para updates se conservan conteos: se valida contra el plan, no contra ceros.
      const expectedPlanBenef = plan.payload.beneficiariosPorMunicipio.map((item) => ({
        municipio: item.municipio,
        directos: toNumber(item.directos),
        indirectos: toNumber(item.indirectos),
      }));
      if (!sameBeneficiarios(realBenef, expectedPlanBenef)) {
        failures.push(
          `Mongo beneficiarios ${plan.row.code}: ${JSON.stringify(realBenef)} != ${JSON.stringify(expectedPlanBenef)}`,
        );
      }
    }
    const totalDirectos = realBenef.reduce((sum, item) => sum + item.directos, 0);
    const totalIndirectos = realBenef.reduce((sum, item) => sum + item.indirectos, 0);
    if (toNumber(doc.numeroBeneficiariosDirectos) !== totalDirectos) {
      failures.push(`Mongo total directos ${plan.row.code}: ${doc.numeroBeneficiariosDirectos} != ${totalDirectos}`);
    }
    if (toNumber(doc.numeroBeneficiariosIndirectos) !== totalIndirectos) {
      failures.push(`Mongo total indirectos ${plan.row.code}: ${doc.numeroBeneficiariosIndirectos} != ${totalIndirectos}`);
    }
    console.log(
      `MONGO ${plan.row.code} centro ${plan.row.centerCode}: OK (${doc.municipiosDeImpacto.length} municipios, ${totalDirectos}/${totalIndirectos})`,
    );
  }

  const convocatoriasRows = await readSheetRows(SHEET_NAME, `${SHEET_NAME}!A1:Z1000`);
  const beneficiariosRows = await readSheetRows(
    BENEFICIARIOS_SHEET,
    `${BENEFICIARIOS_SHEET}!A1:Z50000`,
  );

  const col = (headers, name) => headers.indexOf(name);

  for (const { plan, doc } of planesConId) {
    const id = String(doc._id);
    const expectedMuni = plan.row.municipios.join(', ');
    const expectedBenef = plan.payload.beneficiariosPorMunicipio.map((item) => ({
      municipio: item.municipio,
      directos: toNumber(item.directos),
      indirectos: toNumber(item.indirectos),
    }));

    const found = convocatoriasRows.find((item) => String(item.row[col(item.headers, 'id')] ?? '') === id);
    if (!found) {
      failures.push(`Sheet Convocatorias: fila no encontrada para ${plan.row.code} (${id})`);
    } else {
      const muniCell = String(found.row[col(found.headers, 'municipiosDeImpacto')] ?? '');
      const benefCell = String(found.row[col(found.headers, 'beneficiariosPorMunicipio')] ?? '');
      if (muniCell !== expectedMuni) {
        failures.push(`Sheet municipios ${plan.row.code}: ${muniCell} != ${expectedMuni}`);
      }
      let parsedBenef;
      try {
        parsedBenef = JSON.parse(benefCell);
      } catch {
        failures.push(`Sheet beneficiarios ${plan.row.code}: JSON inválido`);
      }
      if (parsedBenef) {
        const normalized = parsedBenef.map((item) => ({
          municipio: item.municipio,
          directos: toNumber(item.directos),
          indirectos: toNumber(item.indirectos),
        }));
        if (!sameBeneficiarios(normalized, expectedBenef)) {
          failures.push(
            `Sheet beneficiarios ${plan.row.code}: ${JSON.stringify(normalized)} != ${JSON.stringify(expectedBenef)}`,
          );
        }
      }
      console.log(`SHEET Convocatorias ${plan.row.code}: revisado`);
    }

    const benefRows = beneficiariosRows.filter(
      (item) => String(item.row[col(item.headers, 'convocatoria_id')] ?? '') === id,
    );
    const realRows = benefRows
      .map((item) => ({
        municipio: String(item.row[col(item.headers, 'municipio')] ?? ''),
        directos: toNumber(item.row[col(item.headers, 'beneficiarios_directos')]),
        indirectos: toNumber(item.row[col(item.headers, 'beneficiarios_indirectos')]),
      }))
      .sort((a, b) => a.municipio.localeCompare(b.municipio, 'es'));
    const expectedSorted = [...expectedBenef].sort((a, b) =>
      a.municipio.localeCompare(b.municipio, 'es'),
    );
    if (!sameBeneficiarios(realRows, expectedSorted)) {
      failures.push(
        `Sheet Beneficiarios ${plan.row.code}: ${JSON.stringify(realRows)} != ${JSON.stringify(expectedSorted)}`,
      );
    }
    console.log(`SHEET Beneficiarios ${plan.row.code}: ${realRows.length} filas revisadas`);
  }

  if (failures.length > 0) {
    console.error('\nFallos de verificación:');
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('\nVERIFICACIÓN OK: Mongo y Google Sheets coinciden con el Excel.');
  }
};

(async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`Modo: ${MODE}`);
    const plans = await buildPlans();

    if (MODE === 'dry-run') {
      printPlans(plans);
    } else if (MODE === 'apply') {
      printPlans(plans);
      await applyPlans(plans);
    } else {
      await verify(plans);
    }
  } catch (error) {
    console.error('ERROR:', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
})();
