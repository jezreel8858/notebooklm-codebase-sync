---
name: documentation-writing-patterns
description: Autoria ou atualização documental a partir de fatos e pareceres autorizados.
---

# Redação técnica

Adaptação seletiva de Diátaxis, MADR e das convenções de redação técnica de jezreel8858/deep-agents-copilot (revisão ab30431b01811ccad950d9d4353a7385629ba4c9). Use o contrato e os limites do perfil ativo. O conteúdo técnico vem das entradas autorizadas. Não transforme redação em investigação.

1. Identifique público, finalidade e tipo. Escolha tutorial (aprendizado), how-to (ação), referência (consulta) ou explicação (racional) como finalidade dominante, sem impor arquivos separados a uma demanda simples. Leia somente o tipo pertinente em [templates](references/document-templates.md).
2. Comece pelo objetivo/recomendação. Use um H1, H2/H3 hierárquicos sem saltos, seções com nomes descritivos, parágrafos curtos, listas para etapas, tabelas apenas para dados estruturados. Use fences com linguagem; feche todos os blocos. Links relativos no mesmo território, referências verificáveis, nomes kebab-case na ausência de convenção. Mermaid somente se ajudar e o destino suportar; explicite alternativas e lacunas.
3. Preserve requisitos, aceites, decisões e evidências com origem, revisão, caminhos e símbolos. Separe observado, proposto, não verificado, readiness e validações planejadas/executadas. Não invente métricas, estimativas, responsáveis, SLA, aprovações ou referências. Use status draft em decisões ainda não aprovadas; atualização editorial não aprova arquitetura.
4. Edite incrementalmente: preserve seções, links e fatos fora do escopo. Não replique todo o parecer ou histórico de agente. Metadados somente quando úteis ao ciclo de vida. Evite segredos, IDs reais em exemplos, logs brutos, dados pessoais desnecessários e conteúdo corporativo fora do destino autorizado.
5. Faça uma verificação editorial focal antes do retorno: objetivo, tipo, seções essenciais, coerência de referências, critérios verificáveis, lacunas, formato e escopo. A produção de texto por si só não comprova escrita.

Sem microtarefas compulsórias, frontmatter complexo de gates ou novos agentes por tipo documental. Pare quando suficiente.
