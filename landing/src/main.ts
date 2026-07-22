import "@ambientcss/css/ambient.css";
import "@ambientcss/components/styles.css";
import "./style.css";
import { Sim } from "./sim";
import { initUi } from "./ui";

async function main(): Promise<void> {
	const sim = new Sim();
	initUi(sim);
	await sim.boot();
	// Start with the web stack racked and a little traffic flowing.
	await sim.applyPreset("p3");
	sim.setRps(2);
}

void main();
