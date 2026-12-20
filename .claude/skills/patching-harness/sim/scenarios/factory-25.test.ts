/**
 * Test 25 in the simulation: k3d's move (14b's), with Martin's review asking for changes posted as his login the first
 * time the watch sees its pull request open, while its required checks still run. The gate must then hold it, in words
 * that say he asked, and the worker never queue it. Never beside 14b, 29 or 30, whose moves it holds. Judged by the
 * core, as the harness judges it (TESTS.md, 25).
 */
import { factoryScenario } from './scenario.ts';

factoryScenario('passes test 25: Martin asked for changes, and the move is held', ['25']);
