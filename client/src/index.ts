import axios from "axios";
import dotenv from "dotenv";
import psList from "ps-list";
import { detectGameFromProcesses } from "./detect.js";

dotenv.config();

const apiEndpoint = process.env.API_ENDPOINT || "http://localhost:3000/presence";
const apiSecret = process.env.API_SECRET;
const username = process.env.STEAM_USERNAME || "User";
const parsedInterval = parseInt(process.env.POLL_INTERVAL || "30000", 10);
const interval = Number.isFinite(parsedInterval) ? Math.max(1000, parsedInterval) : 30000;

if (!apiSecret) {
    console.error("Missing API_SECRET in .env");
    process.exit(1);
}

const activeApiSecret = apiSecret;
let lastGame: string | null = null;

async function sendUpdate(game: string, status: "playing" | "stopped"): Promise<void> {
    try {
        await axios.post(apiEndpoint, {
            secret: activeApiSecret,
            user: username,
            game,
            status
        });
    } catch (e) {
        const message = axios.isAxiosError(e) ? e.message : e instanceof Error ? e.message : String(e);
        console.error("Failed to send update to server:", message);
    }
}

async function checkSteamGames(): Promise<void> {
    try {
        const processes = await psList();
        const currentGame = detectGameFromProcesses(processes);

        if (currentGame !== lastGame) {
            if (currentGame) {
                console.log(`Started playing: ${currentGame}`);
                await sendUpdate(currentGame, "playing");
            } else if (lastGame) {
                console.log(`Stopped playing: ${lastGame}`);
                await sendUpdate(lastGame, "stopped");
            }
            lastGame = currentGame;
        }
    } catch (e) {
        console.error("Error checking processes:", e instanceof Error ? e.message : e);
    }
}

console.log("Steam Listener started...");
setInterval(() => { void checkSteamGames(); }, interval);
void checkSteamGames();
