# 🏠 Cliara Casa — sua secretária da residência

Programinha que roda **no seu servidor Umbrel** e vigia a casa 24h. Tudo chega no **Telegram** e (opcional) aparece na aba **Casa** do app Cliara.

| O que vigia | Como avisa |
|---|---|
| 🌐 **Internet**: queda, volta, lentidão, teste de velocidade periódico | "🔴 Internet fora do ar — o roteador não responde / provável falha da operadora" e "🟢 voltou (ficou 12 min fora)" |
| 📡 **Quem está no Wi-Fi/rede**: dispositivo novo, intruso | "🚨 Novo dispositivo na sua rede" com botões **✅ É meu** / **🚫 Não reconheço** |
| 🖥️ **Servidor Umbrel**: disco, RAM, temperatura, apps parados | "⚠️ App parou no servidor: bitcoin" |
| 🏡 **Home Assistant**: offline, bateria baixa, fumaça/gás/vazamento, sensores que você escolher | "🔋 Bateria baixa: Sensor da porta (9%)" |
| ☀️ **Resumo diário** às 08:00 | internet + aparelhos + servidor |

Custo: **R$ 0**. O teste de velocidade usa o servidor público gratuito da Cloudflare (sem conta).

---

## Passo 1 — Criar o bot da casa no Telegram (2 min)

> Use um bot **novo**, diferente do bot principal do Cliara (evita conflito).

1. No Telegram, procure **@BotFather** → `/newbot` → dê um nome (ex.: *Cliara Casa*) e um usuário terminando em `bot`.
2. Ele devolve um **token** (`123456:ABC...`). Guarde.
3. Procure **@userinfobot**, mande qualquer mensagem e anote o número do seu **Id** (é o seu *chat id*).
4. Abra o seu novo bot e aperte **Iniciar** (senão ele não consegue te escrever).

## Passo 2 — Instalar no Umbrel (5 min)

No **Windows**, abra o **PowerShell** e conecte no Umbrel (a senha é a mesma que você usa para entrar no painel do Umbrel):

```powershell
ssh umbrel@umbrel.local
```

Depois, **no Umbrel**, rode (linha por linha):

```bash
mkdir -p ~/cliara-casa && cd ~/cliara-casa
curl -L https://github.com/Lucasvirtual/cliara-casa/archive/refs/heads/main.tar.gz | tar xz --strip-components=1
cp .env.example .env
nano .env
```

No editor `nano`, preencha **TELEGRAM_BOT_TOKEN** e **TELEGRAM_CHAT_ID** (o resto pode ficar vazio por enquanto).
Salvar: `Ctrl+O`, `Enter`. Sair: `Ctrl+X`.

Ligue:

```bash
docker compose up -d --build
```

> Se der "permission denied", repita com `sudo docker compose up -d --build`.

Em ~1 minuto chega no Telegram: **"🏠 Cliara Casa ligada!"** e logo depois **"Mapeei sua rede! Encontrei N dispositivos"**. Pronto: a partir daí qualquer aparelho novo gera alerta.

Ver o que está acontecendo: `docker logs -f cliara-casa` (sair com `Ctrl+C`).

## Comandos no Telegram

| Comando | Faz |
|---|---|
| `/casa` | resumo geral |
| `/internet` | estado da internet |
| `/velocidade` | mede agora (↓ ↑ Mbps) |
| `/dispositivos` | quem está online na rede |
| `/rede` | varre a rede agora |
| `/servidor` | saúde do Umbrel |
| `/novos` | aparelhos aguardando decisão |
| `/nome 1A2B Celular do João` | dá apelido (final do MAC ou IP) |

## Passo 3 (opcional) — Ver a casa dentro do app Cliara

1. No **Render** → seu serviço Cliara → **Environment** → copie o valor de **`HOME_AGENT_TOKEN`** (o Render gera sozinho após o próximo deploy).
2. No Umbrel: `cd ~/cliara-casa && nano .env` e preencha:
   - `CLIARA_URL=https://SEU-APP.onrender.com` (sem `/` no final)
   - `HOME_AGENT_TOKEN=` o valor copiado
3. `docker compose up -d` (reinicia com a nova configuração).
4. No app, abra a aba **Casa**. A **Cliara (assistente)** também passa a responder perguntas como *"como está minha internet?"* e inclui a casa nos resumos do Telegram.

> 💡 Bônus: como o agente fala com o Cliara a cada 5 min, o Render grátis deixa de "dormir" e o bot do Telegram principal fica quase 24h no ar.

## Passo 4 (opcional) — Home Assistant

1. No Home Assistant: clique no seu **nome** (canto inferior esquerdo) → aba **Segurança** → **Tokens de acesso de longa duração** → **Criar token** → copie.
2. No `.env` do Umbrel:
   - `HA_URL=http://IP-DA-VM-DO-HOME-ASSISTANT:8123`
   - `HA_TOKEN=` o token
   - `HA_WATCH_ENTITIES=binary_sensor.porta_entrada,sensor.temperatura_sala` (opcional; nomes em *Configurações → Dispositivos → Entidades*)
3. `docker compose up -d`.

O agente avisa sozinho: HA offline/voltou, **baterias ≤ 15%**, sensores de **fumaça, gás, vazamento, CO** acionados, e mudanças nas entidades que você listar.

## Atualizar para uma versão nova

```bash
cd ~/cliara-casa
curl -L https://github.com/Lucasvirtual/cliara-casa/archive/refs/heads/main.tar.gz | tar xz --strip-components=1
docker compose up -d --build
```
(seu `.env` e o histórico em `data/` são preservados)

## Dúvidas comuns

- **Alerta de "novo dispositivo" toda hora com celulares?** Celulares modernos usam "endereço privado" (MAC aleatório) e trocam de identidade por rede/semana. Desative o recurso para a sua rede (Android: *Wi-Fi → rede → Privacidade → Usar MAC do dispositivo*; iPhone: *Endereço Wi-Fi privado → Desativado*) ou apenas toque em **✅ É meu**.
- **Não achou a rede / achou poucos aparelhos?** Defina `LAN_SUBNET=192.168.0.0/24` (use o padrão da sua rede) no `.env`.
- **"Bloquear" o intruso?** O agente avisa e marca como suspeito (e avisa sempre que ele voltar). O bloqueio real é feito no painel do roteador (filtro de MAC) ou trocando a senha do Wi-Fi.
- **Muito aviso à noite?** Entre 23:00–07:00 os avisos comuns chegam **sem som**; só queda de internet, intruso e alertas de segurança tocam. Ajuste com `QUIET_HOURS`.
- **Consumo de dados do teste de velocidade?** ~100–300 MB por teste em conexões rápidas; padrão a cada 3 h (`SPEEDTEST_EVERY_MIN`). Pode desligar com `SPEEDTEST_ENABLED=false`.

## Segurança

- O agente só **lê** (disco e Docker montados como somente-leitura) e nunca expõe porta na internet: ele só faz conexões de saída (Telegram, Cloudflare e, se configurado, seu Cliara).
- Só responde ao **seu** chat id do Telegram.
- Nunca compartilhe o `.env` (tem seus tokens).
