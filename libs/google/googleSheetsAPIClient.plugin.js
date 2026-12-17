import 'dotenv/config'
import { google } from 'googleapis';

let credentials;
if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    try {
        credentials = JSON.parse(raw);
    } catch (error) {
        // dotenv convierte los \n del JSON a saltos de línea reales; el runtime de Vercel no.
        const normalized = raw.replace(/\\?\r?\n/g, '\\n');
        credentials = JSON.parse(normalized);
    }
}

const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

export const googleSheetsClient = google.sheets({ version: 'v4', auth });