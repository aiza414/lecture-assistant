import { config } from "dotenv";
import OpenAI from "openai";
import Groq from "groq-sdk";

config({ override: false });

function maskStatus(val) {
  return Boolean(val && val.trim().length > 0);
}

async function main() {
  const openrouterKey = process.env.OPENROUTER_API_KEY?.trim() || "";
  const openrouterModel = process.env.OPENROUTER_MODEL?.trim() || "";
  const openrouterFallback = process.env.OPENROUTER_FALLBACK_MODEL?.trim() || "";
  const groqKey = process.env.GROQ_API_KEY?.trim() || "";
  const supabaseUrl = process.env.SUPABASE_URL?.trim() || "";
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || "";
  const supabaseBucket = process.env.SUPABASE_BUCKET?.trim() || "";

  console.log("Env check (values hidden):");
  console.log("  OPENROUTER_API_KEY present:", maskStatus(openrouterKey));
  console.log("  OPENROUTER_MODEL:", openrouterModel || "(unset)");
  console.log("  OPENROUTER_FALLBACK_MODEL:", openrouterFallback || "(unset)");
  console.log("  GROQ_API_KEY present:", maskStatus(groqKey));
  console.log("  SUPABASE_URL present:", maskStatus(supabaseUrl));
  console.log("  SUPABASE_SERVICE_ROLE_KEY present:", maskStatus(supabaseServiceKey));
  console.log("  SUPABASE_BUCKET:", supabaseBucket || "(unset)");

  if (openrouterKey && openrouterModel) {
    try {
      const client = new OpenAI({
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: openrouterKey,
        timeout: 60_000,
      });
      const res = await client.chat.completions.create({
        model: openrouterModel,
        messages: [{ role: "user", content: "Reply with OK in one word." }],
        max_tokens: 512,
      });
      const reply = res.choices[0]?.message?.content?.trim() || "(empty)";
      console.log("OpenRouter primary reply:", reply);
      if (reply === "(empty)" && openrouterFallback) {
        const fbRes = await client.chat.completions.create({
          model: openrouterFallback,
          messages: [{ role: "user", content: "Reply with OK in one word." }],
          max_tokens: 512,
        });
        console.log("OpenRouter fallback reply:", fbRes.choices[0]?.message?.content?.trim() || "(empty)");
      }
    } catch (err) {
      console.error("OpenRouter primary failed:", err instanceof Error ? err.message : String(err));
    }
  }

  if (groqKey) {
    try {
      const groq = new Groq({ apiKey: groqKey });
      const models = await groq.models.list();
      const whisper = (models.data || []).filter((m) => m.id.includes("whisper")).map((m) => m.id);
      console.log("Groq Whisper models accessible:", whisper.join(", ") || "(none listed)");
    } catch (err) {
      console.error("Groq check failed:", err instanceof Error ? err.message : String(err));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
