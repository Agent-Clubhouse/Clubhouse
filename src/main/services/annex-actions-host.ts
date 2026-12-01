import { AnnexActions } from './annex-actions';
import { actionHistory, changeHumanAction, humanActionsCatalog } from './actions';

export const annexActions = new AnnexActions({ catalog: humanActionsCatalog, history: actionHistory, change: changeHumanAction });
