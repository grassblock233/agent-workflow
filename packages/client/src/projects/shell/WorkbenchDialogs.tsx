import type { RefObject } from 'react';
import type { Catalog, Interaction, ProjectInfo, Resource, SkillSelection, Workflow } from '@weave/contracts';
import type { NodeCatalog } from '../../api/index';
import PendingInteraction from '../../approval/PendingInteraction';
import { ShellApproval } from '../../approval/ShellApproval';
import ModelSettings from '../../library/ModelSettings';
import ProjectSettings from '../../library/ProjectSettings';
import type { RepairTarget } from '../dependencyRepair';
import type { Choice } from '../../run/SkillChoices';
import { SkillChoices } from '../../run/SkillChoices';
import DeleteWorkflowDialog from '../DeleteWorkflowDialog';
import NewWorkflowDialog from '../NewWorkflowDialog';
import ProjectCloseDialog from '../ProjectCloseDialog';
import { SettingsDialog, type SettingsPage } from '../ProjectMenu';
import UnsavedDialog from '../UnsavedDialog';
import type { CloseState } from './types';

export type WorkbenchDialogsModel = {
  pendingInteraction?: {
    item: Interaction;
    queued: number;
    online: boolean;
    forbidden: boolean;
    automatic: boolean;
    dismiss: () => void;
    refresh: () => void;
  };
  settings?: {
    initialPage: SettingsPage;
    project?: ProjectInfo;
    projectError: string;
    projectId: string;
    catalog?: Catalog;
    nodeTypes?: NodeCatalog;
    resourcesError: string;
    repair?: RepairTarget;
    trigger: RefObject<HTMLElement | null>;
    onRepairOpened: () => void;
    onReloadResources: () => Promise<void>;
    onReloadProject: () => Promise<ProjectInfo>;
    onProjectUpdate: (next: ProjectInfo) => void;
    onClose: () => void;
  };
  guard?: {
    trigger: RefObject<HTMLElement | null>;
    workflowName: string;
    message?: string;
    onSave: () => Promise<boolean>;
    onDiscard: () => void;
    onCancel: () => void;
  };
  close?: {
    trigger: RefObject<HTMLElement | null>;
    state: CloseState;
    onBack: () => void;
    onContinue: () => void;
    onRetry: () => void;
  };
  deleteWorkflow?: {
    trigger: RefObject<HTMLElement | null>;
    name: string;
    savedName: string;
    dirty: boolean;
    onClose: () => void;
    onDelete: () => Promise<void>;
  };
  templateSource?: {
    trigger: RefObject<HTMLElement | null>;
    defaultName: string;
    onClose: () => void;
    onSubmitName: (name: string) => Promise<void>;
  };
  nameDialog?: {
    trigger: RefObject<HTMLElement | null>;
    defaultName: string;
    mode: 'create' | 'rename';
    templates?: Resource<Workflow>[];
    initialTemplate: string;
    onClose: () => void;
    onSubmitName: (name: string, template?: Workflow) => Promise<void>;
  };
  skillPrompt?: {
    choices: Choice[];
    error?: string;
    busy: boolean;
    repair: string;
    onClose: () => void;
    start: (picked: SkillSelection[]) => void;
  };
};

function SettingsContent({ error }: { error: string }) {
  return <p role="status">{error || '正在读取工程…'}</p>;
}

export default function WorkbenchDialogs({ model }: { model: WorkbenchDialogsModel }) {
  const { pendingInteraction, settings, guard, close, deleteWorkflow, templateSource, nameDialog, skillPrompt } =
    model;
  return (
    <>
      {pendingInteraction &&
        (pendingInteraction.item.kind === 'shell_approval' ? (
          <ShellApproval
            key={pendingInteraction.item.id}
            item={pendingInteraction.item}
            queued={pendingInteraction.queued}
            online={pendingInteraction.online}
            forbidden={pendingInteraction.forbidden}
            automatic={pendingInteraction.automatic}
            dismiss={pendingInteraction.dismiss}
            refresh={pendingInteraction.refresh}
          />
        ) : (
          <PendingInteraction
            key={pendingInteraction.item.id}
            item={pendingInteraction.item}
            online={pendingInteraction.online}
            onClose={pendingInteraction.dismiss}
            refresh={pendingInteraction.refresh}
          />
        ))}
      {settings && (
        <SettingsDialog
          initialPage={settings.initialPage}
          models={
            settings.project ? (
              <ModelSettings
                providerToRepair={settings.repair?.providerId}
                onRepairOpened={settings.onRepairOpened}
                project={settings.project}
                catalog={settings.catalog}
                resourcesError={settings.resourcesError}
                onReloadResources={settings.onReloadResources}
                onReloadProject={settings.onReloadProject}
                onProjectUpdate={settings.onProjectUpdate}
              />
            ) : (
              <SettingsContent error={settings.projectError} />
            )
          }
          trigger={settings.trigger}
          onClose={settings.onClose}
        >
          {settings.project ? (
            <ProjectSettings
              projectId={settings.projectId}
              project={settings.project}
              catalog={settings.catalog}
              tools={settings.nodeTypes?.tools}
              onProjectUpdate={settings.onProjectUpdate}
              onReloadProject={settings.onReloadProject}
              onReloadResources={settings.onReloadResources}
            />
          ) : (
            <SettingsContent error={settings.projectError} />
          )}
        </SettingsDialog>
      )}
      {guard && (
        <UnsavedDialog
          trigger={guard.trigger}
          workflowName={guard.workflowName}
          message={guard.message}
          onSave={guard.onSave}
          onDiscard={guard.onDiscard}
          onCancel={guard.onCancel}
        />
      )}
      {close && (
        <ProjectCloseDialog
          trigger={close.trigger}
          state={close.state}
          onBack={close.onBack}
          onContinue={close.onContinue}
          onRetry={close.onRetry}
        />
      )}
      {deleteWorkflow && (
        <DeleteWorkflowDialog
          trigger={deleteWorkflow.trigger}
          name={deleteWorkflow.name}
          savedName={deleteWorkflow.savedName}
          dirty={deleteWorkflow.dirty}
          onClose={deleteWorkflow.onClose}
          onDelete={deleteWorkflow.onDelete}
        />
      )}
      {templateSource && (
        <NewWorkflowDialog
          mode="template"
          trigger={templateSource.trigger}
          defaultName={templateSource.defaultName}
          onClose={templateSource.onClose}
          onSubmitName={templateSource.onSubmitName}
        />
      )}
      {nameDialog && (
        <NewWorkflowDialog
          trigger={nameDialog.trigger}
          defaultName={nameDialog.defaultName}
          onClose={nameDialog.onClose}
          mode={nameDialog.mode}
          templates={nameDialog.templates}
          initialTemplate={nameDialog.mode === 'create' ? nameDialog.initialTemplate : ''}
          onSubmitName={nameDialog.onSubmitName}
        />
      )}
      {skillPrompt && (
        <SkillChoices
          choices={skillPrompt.choices}
          error={skillPrompt.error}
          busy={skillPrompt.busy}
          repair={skillPrompt.repair}
          onClose={skillPrompt.onClose}
          start={skillPrompt.start}
        />
      )}
    </>
  );
}

