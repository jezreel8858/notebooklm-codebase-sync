import { evaluateAnswers } from '../src/application/evaluation/scorer.ts';
import { errorMessage } from '../src/shared/validation.ts';

try {
    console.log(JSON.stringify(evaluateAnswers(process.argv.slice(2)), null, 2));
} catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
}
