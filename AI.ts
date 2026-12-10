/**
 * Appointment Booking Agent (hair salon)
 *
 * Setup:
 *   npm install
 *   Install Ollama, then run: ollama pull qwen2.5:3b
 *   Start Ollama and run: npm start
 *
 * .env:
 *   SUPABASE_URL, SUPABASE_SECRET_KEY
 *
 * Supabase SQL:
 *   create table appointments (
 *     id uuid primary key default gen_random_uuid(),
 *     customer_name text not null,
 *     customer_email text not null,
 *     service text not null,
 *     starts_at timestamptz not null,
 *     ends_at timestamptz not null,
 *     status text not null default 'confirmed',
 *     calendar_event_id text
 *   );
 *   create table services (
 *     name text primary key,
 *     duration_minutes int not null
 *   );
 *   insert into services values ('haircut', 45), ('colouring', 120), ('beard trim', 20);
 */
import "dotenv/config";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import ollama, { type Message, type Tool } from "ollama";
import { createClient } from "@supabase/supabase-js";
 
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}. Check your .env file.`);
  return value;
}

const supabase = createClient(
  requiredEnv("SUPABASE_URL"),
  requiredEnv("SUPABASE_SECRET_KEY")
);
 
const TZ = "Europe/Brussels";
const MODEL = "qwen2.5:3b";
 
// Opening hours: 0 = Sunday ... 6 = Saturday. null = closed.
const OPENING_HOURS: Record<number, [number, number] | null> = {
  0: null,
  1: null, // closed Mondays? change to [9, 18] if you're open
  2: [9, 18],
  3: [9, 18],
  4: [9, 20],
  5: [9, 18],
  6: [9, 16],
};
 
/* ------------------------------------------------------------------ */
/* 1. Tool definitions                                                */
/* ------------------------------------------------------------------ */
 
const tools: Tool[] = [
  {
    type: "function",
    function: {
      name: "get_opening_hours",
      description: "Returns the salon's opening hours and list of services with durations.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "check_availability",
      description:
        "Check whether a specific start time is free for a service. If not free, returns the nearest free alternatives on the same day.",
      parameters: {
        type: "object",
        properties: {
          service: { type: "string", description: "e.g. 'haircut'" },
          start: {
            type: "string",
            description: "Requested start in ISO 8601 local time, e.g. 2026-12-14T14:00",
          },
        },
        required: ["service", "start"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description:
        "Book the appointment. Only call after the customer confirmed the time AND you have their name and email.",
      parameters: {
        type: "object",
        properties: {
          customer_name: { type: "string" },
          customer_email: { type: "string", description: "The complete email address exactly as provided by the customer." },
          service: { type: "string" },
          start: { type: "string", description: "ISO 8601 local time" },
        },
        required: ["customer_name", "customer_email", "service", "start"],
      },
    },
  },
];
 
/* ------------------------------------------------------------------ */
/* 2. Tool implementations                                             */
/* ------------------------------------------------------------------ */
 
// Treat an ISO string without offset as Europe/Brussels local time.
function toDate(local: string): Date {
  const asUtc = new Date(local + "Z");
  const tzOffsetMs =
    new Date(asUtc.toLocaleString("en-US", { timeZone: TZ })).getTime() -
    new Date(asUtc.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return new Date(asUtc.getTime() - tzOffsetMs);
}
 
async function getDuration(service: string): Promise<number | null> {
  const { data, error } = await supabase
    .from("services")
    .select("duration_minutes")
    .ilike("name", service)
    .maybeSingle();
  if (error) throw new Error(`Could not read services: ${error.message}`);
  return data?.duration_minutes ?? null;
}
 
async function isSlotFree(start: Date, end: Date): Promise<boolean> {
  const day = new Date(start.toLocaleString("en-US", { timeZone: TZ })).getDay();
  const hours = OPENING_HOURS[day];
  if (!hours) return false;
 
  const localStart = new Date(start.toLocaleString("en-US", { timeZone: TZ }));
  const localEnd = new Date(end.toLocaleString("en-US", { timeZone: TZ }));
  const startH = localStart.getHours() + localStart.getMinutes() / 60;
  const endH = localEnd.getHours() + localEnd.getMinutes() / 60;
  if (startH < hours[0] || endH > hours[1]) return false;
 
  // Overlap check: existing.start < new.end AND existing.end > new.start
  const { data, error } = await supabase
    .from("appointments")
    .select("id")
    .eq("status", "confirmed")
    .lt("starts_at", end.toISOString())
    .gt("ends_at", start.toISOString());
  if (error) throw new Error(`Could not check appointments: ${error.message}`);
 
  return data.length === 0;
}
 
async function checkAvailability(input: { service: string; start: string }) {
  const duration = await getDuration(input.service);
  if (!duration) return { error: `Unknown service '${input.service}'` };
 
  const start = toDate(input.start);
  const end = new Date(start.getTime() + duration * 60_000);
 
  if (await isSlotFree(start, end)) return { available: true };
 
  // Look for alternatives on the same day, every 30 min, +/- 4 hours
  const alternatives: string[] = [];
  for (let offset = -8; offset <= 8 && alternatives.length < 3; offset++) {
    if (offset === 0) continue;
    const s = new Date(start.getTime() + offset * 30 * 60_000);
    const e = new Date(s.getTime() + duration * 60_000);
    if (await isSlotFree(s, e)) {
      alternatives.push(
        s.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })
      );
    }
  }
  return { available: false, alternatives_same_day: alternatives };
}
 
async function bookAppointment(input: {
  customer_name: string;
  customer_email: string;
  service: string;
  start: string;
}) {
  const duration = await getDuration(input.service);
  if (!duration) return { error: `Unknown service '${input.service}'` };
 
  const start = toDate(input.start);
  const end = new Date(start.getTime() + duration * 60_000);
 
  // Re-check right before writing (someone else may have booked meanwhile)
  if (!(await isSlotFree(start, end))) {
    return { error: "Slot is no longer available. Call check_availability again." };
  }
 
  const { data, error } = await supabase
    .from("appointments")
    .insert({
      customer_name: input.customer_name,
      customer_email: input.customer_email,
      service: input.service,
      starts_at: start.toISOString(),
      ends_at: end.toISOString(),
    })
    .select()
    .single();
  if (error) return { error: error.message };
 
  return { success: true, appointment_id: data.id, customer_email: input.customer_email };
}
 
function toolString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing or invalid tool argument: ${key}`);
  }
  return value;
}

function customerEmail(history: Message[]): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    if (message.role !== "user" || !message.content.includes("@")) continue;
    const matches = [...message.content.matchAll(
      /(?:^|[\s(<])([a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)(?=$|[\s)>,;!?]|\.(?:\s|$))/g,
    )];
    const emails = new Set(matches.map((match) => match[1]));
    const atSigns = [...message.content].filter((character) => character === "@").length;
    return matches.length === atSigns && emails.size === 1 ? matches[0][1] : null;
  }
  return null;
}

async function runTool(name: string, input: Record<string, unknown>, history: Message[]): Promise<unknown> {
  try {
    switch (name) {
      case "get_opening_hours": {
        const { data, error } = await supabase.from("services").select("*");
        if (error) throw new Error(`Could not read services: ${error.message}`);
        if (data.length === 0) return { error: "No services are configured in the database. Add services and their durations before booking." };
        return { opening_hours: OPENING_HOURS, services: data };
      }
      case "check_availability":
        return await checkAvailability({
          service: toolString(input, "service"),
          start: toolString(input, "start"),
        });
      case "book_appointment": {
        const email = customerEmail(history);
        if (!email) return { error: "Ask the customer to provide one complete email address before booking." };
        return await bookAppointment({
          customer_name: toolString(input, "customer_name"),
          customer_email: email,
          service: toolString(input, "service"),
          start: toolString(input, "start"),
        });
      }
      default:
        return { error: `Unknown tool ${name}` };
    }
  } catch (e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
 
/* ------------------------------------------------------------------ */
/* 3. The agent loop                                                   */
/* ------------------------------------------------------------------ */
 
const conversations = new Map<string, Message[]>(); // use a DB table in production
 
function systemPrompt() {
  return `You are the booking assistant for a hair salon. Be friendly and brief.
Current date/time: ${new Date().toLocaleString("en-GB", { timeZone: TZ, dateStyle: "full", timeStyle: "short" })} (${TZ}).
Rules:
- Always call check_availability before promising a time.
- Before booking you need: name, email, service, and the customer's explicit confirmation of the time.
- Copy the customer's full email address exactly; never guess or shorten it.
- When a booking succeeds, use the email returned by the booking tool.
- Never invent opening hours or services; use get_opening_hours.
- Bookings are stored in the database only; do not promise a confirmation email or calendar invitation.
- If a request is outside booking (complaints, prices you don't know), say a team member will follow up.
- Reply in the customer's language.`;
}
 
export async function handleMessage(customerId: string, text: string): Promise<string> {
  const history = conversations.get(customerId) ?? [];
  history.push({ role: "user", content: text });
 
  // Loop until the model stops asking for tools
  for (let turn = 0; turn < 8; turn++) {
    const response = await ollama.chat({
      model: MODEL,
      options: { num_predict: 1000 },
      tools,
      messages: [{ role: "system", content: systemPrompt() }, ...history],
    });
 
    history.push(response.message);
 
    if (!response.message.tool_calls?.length) {
      conversations.set(customerId, history);
      return response.message.content;
    }
 
    for (const call of response.message.tool_calls) {
      const result = await runTool(call.function.name, call.function.arguments, history);
      history.push({
        role: "tool",
        tool_name: call.function.name,
        content: JSON.stringify(result),
      });
    }
  }
 
  return "Sorry, something went wrong. A team member will get back to you.";
}
 
/* ------------------------------------------------------------------ */
/* 4. Try it from the terminal (replace with WhatsApp/web chat later)  */
/* ------------------------------------------------------------------ */
 
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal.setPrompt("You: ");
    console.log("Chat with the booking agent. Type 'exit' to quit.");
    terminal.prompt();
    try {
      for await (const line of terminal) {
        const message = line.trim();
        if (message.toLowerCase() === "exit") break;
        if (message) {
          const reply = await handleMessage("terminal-user", message);
          console.log(`Agent: ${reply}`);
        }
        terminal.prompt();
      }
    } finally {
      terminal.close();
    }
  })();
}
 