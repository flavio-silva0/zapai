const axios = require('axios');
require('dotenv').config();

(async () => {
  try {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      console.error('GEMINI_API_KEY não definido no ambiente');
      process.exitCode = 2;
      return;
    }
    const models = [];
    let pageToken;
    do {
      const { data } = await axios.get('https://generativelanguage.googleapis.com/v1beta/models', {
        headers: { 'x-goog-api-key': key },
        params: { pageToken, pageSize: 100 },
        timeout: 15000,
      });
      models.push(...(data.models || []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    console.log(JSON.stringify({ models }, null, 2));
  } catch (error) {
    console.error('Falha ao consultar o catálogo Gemini.', { status: error.response?.status });
    process.exitCode = 1;
  }
})();
