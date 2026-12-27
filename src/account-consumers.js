import { outfitSettingsConsumer, outfitBindingsConsumer, outfitRecordConsumers } from './account-documents/outfit.js';
import { discoverySettingsConsumer, discoveryPromptsConsumer } from './account-documents/worldbook-discovery.js';
import { advisorSettingsConsumer, oraclePersonasConsumer, advisorRecordConsumers } from './account-documents/oracle-advisor.js';
import { diagnosisSettingsConsumer, diagnosisRecordConsumers } from './account-documents/oracle-diagnosis.js';
import { correctionSettingsConsumer, correctionRecordConsumers } from './account-documents/oracle-correction.js';
import { lorebookSettingsConsumer, lorebookRecordConsumers } from './account-documents/oracle-lorebook.js';
import { evolutionSettingsConsumer, evolutionRecordConsumers } from './account-documents/oracle-evolution.js';
import { presetWorkspaceConsumer, presetIdentityConsumer, presetRecordConsumers } from './account-documents/preset-workbench.js';
import { genesisDocumentConsumers, genesisRecordConsumers } from './genesis/consumers.js';

// Trusted composition only; no client-controlled registration or storage paths.
export const documentConsumers = Object.freeze([
    outfitSettingsConsumer, outfitBindingsConsumer, discoverySettingsConsumer, discoveryPromptsConsumer, advisorSettingsConsumer,
    oraclePersonasConsumer, diagnosisSettingsConsumer, correctionSettingsConsumer, lorebookSettingsConsumer,
    evolutionSettingsConsumer, presetWorkspaceConsumer, presetIdentityConsumer, ...genesisDocumentConsumers,
]);

export const recordConsumers = Object.freeze([
    ...outfitRecordConsumers,
    ...advisorRecordConsumers,
    ...diagnosisRecordConsumers,
    ...correctionRecordConsumers,
    ...lorebookRecordConsumers,
    ...evolutionRecordConsumers,
    ...presetRecordConsumers,
    ...genesisRecordConsumers,
]);
