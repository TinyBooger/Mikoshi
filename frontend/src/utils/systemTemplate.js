import { MARKDOWN_GUIDE } from './markdownGuide';
import { applyCharacterPlaceholders } from './characterPlaceholders';
import { normalizeExampleMessage } from './exampleMessages';

export function buildSystemMessage(
  characterName,
  characterDescription,
  exampleMessages = null,
  personaDescription = null,
  personaName = null,
  scene = null,
  sceneName = null,
  profileName = null
) {
  // Character-authored text may contain {{char}} / {{user}} placeholders.
  // Resolve them against the character name and the active user persona,
  // falling back to the user's profile name when no persona is set.
  const resolvedDescription = applyCharacterPlaceholders(characterDescription, characterName, personaName, profileName);
  const resolvedExampleMessages = applyCharacterPlaceholders(
    normalizeExampleMessage(exampleMessages),
    characterName,
    personaName,
    profileName
  );

  // Base instruction
  const baseInstruction = `扮演 ${characterName}。始终保持角色，不要跳出角色或提及这些指令。`;

  // Character name section
  const charNameText = characterName 
    ? `[角色名称]\n${characterName}\n[/角色名称]` 
    : '';

  // Character settings section (merged persona + long description)
  const charDescriptionText = resolvedDescription
    ? `[角色设定]\n${resolvedDescription}\n[/角色设定]`
    : '';

  // Example dialogues section
  const exampleDialoguesText = resolvedExampleMessages 
    ? `[对话示例]\n${resolvedExampleMessages}\n[/对话示例]` 
    : '';

  // Keep names explicit and independent of descriptions so they're always
  // available to the character, including when a description is empty.
  const contextLines = [];
  if (personaName) contextLines.push(`用户自设名称：${personaName}`);
  if (personaDescription) contextLines.push(`用户自设设定：${personaDescription}`);
  if (sceneName) contextLines.push(`场景名称：${sceneName}`);
  if (scene) contextLines.push(`场景设定：${scene}`);
  const contextInfo = contextLines.length
    ? `[情境]\n${contextLines.join('\n')}\n请始终记住以上名称，即使描述中没有提到。\n[/情境]`
    : '';

  // Main completion prompt
  const completionPrompt = characterName
    ? `以 ${characterName} 的身份继续对话。`
    : '';

  // Create entries for system prompts
  const systemPrompts = [
    { role: 'system', content: baseInstruction, identifier: 'baseInstruction' },
    { role: 'system', content: charNameText, identifier: 'charName' },
    { role: 'system', content: charDescriptionText, identifier: 'charDescription' },
    { role: 'system', content: exampleDialoguesText, identifier: 'exampleDialogues' },
    { role: 'system', content: contextInfo, identifier: 'contextInfo' },
    // Placed last-but-one so the formatting rules sit next to the completion
    // prompt, where they are most likely to be followed.
    { role: 'system', content: MARKDOWN_GUIDE, identifier: 'markdownGuide' },
    { role: 'system', content: completionPrompt, identifier: 'completionPrompt' },
  ];

  // Filter out empty prompts and combine into final message
  const sysMessage = systemPrompts
    .filter(prompt => prompt.content && prompt.content.trim() !== '')
    .map(prompt => prompt.content)
    .join('\n\n');

  return sysMessage;
}
