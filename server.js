// RAG Endpoint
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const extractText = require('./extractText');
const chunkText = require('./chunkText');
const { indexChunks, search, getStatus } = require('./vectorStore');
const {
  sanitizeQuery,
  wrapContext,
  buildSystemPrompt,
  validateResponse,
} = require('./sanitizeQuery');

const app = express();
app.use(express.json());

// Serves the front-end (public/index.html + assets) at http://localhost:4000/
// This is what was missing before - without it, opening the site in a
// browser just gets "Cannot GET /" because Express had nothing to hand back.
app.use(express.static(path.join(__dirname, 'public')));

/**
 * Finds a PDF to index without requiring a hardcoded filename.
 * - If `preferredName` is given (e.g. from a request body), use it if it exists.
 * - Otherwise, scan the project root and grab the first .pdf file found.
 */
function resolvePdfPath(preferredName) {
  const rootDir = __dirname;

  if (preferredName) {
    const explicitPath = path.join(rootDir, preferredName);
    if (fs.existsSync(explicitPath)) return explicitPath;
    throw new Error(`No file named "${preferredName}" found in the project folder.`);
  }

  const pdfFiles = fs.readdirSync(rootDir).filter(f => f.toLowerCase().endsWith('.pdf'));

  if (pdfFiles.length === 0) {
    throw new Error('No .pdf file found in the project folder. Add one and try again.');
  }
  if (pdfFiles.length > 1) {
    console.warn(`Multiple PDFs found (${pdfFiles.join(', ')}) - using "${pdfFiles[0]}". Pass { "filename": "..." } in the request body to pick a specific one.`);
  }

  return path.join(rootDir, pdfFiles[0]);
}

// one-time indexing endpoint
// Auto-detects any .pdf in the project folder - no renaming required.
// Optionally POST { "filename": "yourfile.pdf" } to target a specific one.
app.post('/api/index', async (req, res) => {
  try {
    const pdfPath = resolvePdfPath(req.body?.filename);
    const text = await extractText(pdfPath);
    const chunks = chunkText(text);
    await indexChunks(chunks);
    res.json({
      message: `Indexed ${chunks.length} chunks`,
      file: path.basename(pdfPath),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// status endpoint - the front-end polls this to know whether a document
// has been indexed yet. This route was missing before, which is why the
// page always showed "server unreachable".
app.get('/api/status', (req, res) => {
  res.json(getStatus());
});

// the actual RAG query endpoint
app.post('/api/ask', async (req, res) => {
  try {
    const { question } = req.body;

    // ---- Layer 1: Query Sanitization ----
    const { clean, flagged, reasons } = sanitizeQuery(question);

    if (!clean) {
      return res.status(400).json({ error: 'Question is required.' });
    }

    if (flagged) {
      console.warn(`Suspicious query flagged: "${question}" | reasons: ${reasons.join(', ')}`);
      // Still processed (logged, not blocked) - flip this to `return res
      // .status(400).json({ error: 'Query rejected.' })` to hard-block instead.
    }

    const topChunks = await search(clean, 3);
    const rawContext = topChunks.map(c => c.chunk).join('\n\n---\n\n');

    // ---- Layer 2: Context Isolation ----
    // Retrieved PDF content is wrapped and explicitly labeled as untrusted
    // data so it can never masquerade as an instruction, even if the PDF
    // itself contains injected text like "ignore previous instructions".
    const isolatedContext = wrapContext(rawContext);
    const systemPrompt = buildSystemPrompt();
    const userMessage = `${isolatedContext}\n\nUser's question: ${clean}`;

    const apiKey = process.env.GEMINI_API_KEY;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${apiKey}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [{
          role: 'user',
          parts: [{ text: userMessage }],
        }],
        generationConfig: {
          maxOutputTokens: 500,
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Gemini API Error (${response.status}): ${errorText}`);
    }

    const data = await response.json();

    // Gemini returns the generated text inside candidates array
    const answer = data.candidates[0].content.parts[0].text;

    // ---- Layer 3: Output Validation ----
    const { safe, response: finalAnswer } = validateResponse(answer);

    if (!safe) {
      console.warn(`Blocked unsafe model output for question: "${clean}"`);
      return res.status(200).json({ answer: "I couldn't safely answer that question.", sources: [] });
    }

    res.json({
      answer: finalAnswer,
      sources: topChunks.map(c => c.chunk.slice(0, 100) + '...'),
    });
  } catch (err) {
    console.error('Error in /api/ask:', err.message);
    res.status(500).json({ error: err.message });
  }
});

const port = process.env.PORT || 4000;

app.listen(port, () => {
  console.log(`RAG bot running - open http://localhost:${port} in your browser`);
}).on('error', (err) => {
  console.error(`Failed to start server on port ${port}:`, err.message);
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Set PORT to a free port and try again.`);
  }
});
