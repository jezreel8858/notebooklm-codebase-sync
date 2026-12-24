import { parseCliArgs, printHelp } from './presentation/cli/arguments.ts';
import { runPipeline } from './application/pipeline/pipeline.ts';

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
    const cli = parseCliArgs(argv);
    if (cli.help) {
        printHelp();
        return;
    }
    await runPipeline(cli);
}
