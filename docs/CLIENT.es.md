# Conectar un agente de código

[English](CLIENT.md)

La orden `its-hosted` permite que un agente de código despliegue en tu propio servidor el proyecto que tienes abierto. Se
ejecuta en tu equipo, lee la carpeta del proyecto y llega al servidor por SSH. Necesita Linux, macOS o WSL, Node.js 24 y
OpenSSH. El servidor se instala como explica [deploy/README.es.md](../deploy/README.es.md).

## 1. Instala la orden

Hasta que se publique el paquete, constrúyela desde un clon de este repositorio:

```sh
pnpm install
pnpm build
chmod +x apps/mcp/dist/bin/its-hosted.js
ln -s "$PWD/apps/mcp/dist/bin/its-hosted.js" ~/.local/bin/its-hosted
```

## 2. Crea una clave que solo llegue a la API

Crea una clave para esto y para nada más:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/its_hosted
```

En el servidor, crea una cuenta que solo sirva para esto. No uses la tuya: los límites de más abajo son para toda la
cuenta, y algunos no se pueden poner a una sola clave.

```sh
sudo useradd --create-home --shell /usr/sbin/nologin its-hosted-tunnel
sudo usermod --password '*' its-hosted-tunnel
sudo install -d -m 755 /home/its-hosted-tunnel/.ssh
sudo install -m 644 /dev/null /home/its-hosted-tunnel/.ssh/authorized_keys
sudoedit /home/its-hosted-tunnel/.ssh/authorized_keys
```

Escribe la parte pública de la clave en ese archivo, en una sola línea que empiece con estos límites:

```
restrict,port-forwarding,permitopen="127.0.0.1:8470",command="/bin/false" ssh-ed25519 AAAA... its-hosted
```

**Por sí solos no bastan.** `port-forwarding` vuelve a permitir todos los tipos de reenvío y `permitopen` solo limita uno:
con la clave, alguien aún podría abrir puertos en el servidor y llegar a sus sockets Unix. Por eso el servidor SSH también
tiene que limitar la cuenta. Crea `/etc/ssh/sshd_config.d/its-hosted.conf`, o añade esto al final de
`/etc/ssh/sshd_config` si ese archivo no incluye la carpeta:

```
Match User its-hosted-tunnel
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8470
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    ForceCommand /bin/false
```

Comprueba el archivo, cárgalo y mira qué se aplica a la cuenta. En algunos sistemas el servicio se llama `sshd`.

```sh
sudo sshd -t && sudo systemctl reload ssh
sudo sshd -T -C user=its-hosted-tunnel,host=laptop,addr=192.0.2.1 | grep -Ei 'forward|permit(open|listen|tunnel|tty)'
```

Tiene que decir `allowtcpforwarding local`, `allowstreamlocalforwarding no`, `permitopen 127.0.0.1:8470` y
`permitlisten none`. Con las dos partes, la clave no abre ninguna terminal, no ejecuta órdenes y solo llega al puerto 8470
del propio servidor, donde escucha la API (`ITS_HOSTED_API_PORT`). Si cambias ese puerto, cámbialo en las dos.

Después conéctate una vez a mano, para que tu equipo guarde la clave de host del servidor:

```sh
ssh -i ~/.ssh/its_hosted its-hosted-tunnel@server.example
```

Antes de responder `yes`, ejecuta `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` en la consola del servidor y
comprueba que las dos huellas son iguales. La conexión termina enseguida, porque la clave no ejecuta nada.

Si la clave tiene contraseña, cárgala en `ssh-agent`: el cliente nunca la pide.

## 3. Crea un token

En el servidor:

```sh
docker compose -f deploy/compose.yaml exec server its-hosted-admin token create --name laptop --scope deploy
```

En tu equipo, guárdalo en un archivo que solo tú puedas leer, con el nombre del perfil (aquí `home`):

```sh
mkdir -p ~/.config/its-hosted
install -m 600 /dev/null ~/.config/its-hosted/home.token
nano ~/.config/its-hosted/home.token
```

Nunca pegues el token en una conversación con un agente. Ninguna herramienta lo pide. Un token con el alcance `read`
puede mirar, pero no desplegar.

Los demás usuarios de tu equipo no deben poder escribir en esta carpeta ni en ninguna de las que la contienen: podrían
hacer que el token se envíe a otro sitio. Si pueden, el cliente se niega a conectar y muestra la orden `chmod` que lo
corrige. Los archivos de la carpeta no pueden ser enlaces.

## 4. Describe la conexión

Crea `~/.config/its-hosted/profiles.json`:

```json
{
  "profiles": {
    "home": {
      "ssh": {
        "host": "server.example",
        "user": "its-hosted-tunnel",
        "identityFile": "~/.ssh/its_hosted"
      }
    }
  }
}
```

| Ajuste | Significado |
|---|---|
| `ssh.host` | Nombre o dirección del servidor, o un `Host` de tu `~/.ssh/config`. |
| `ssh.user`, `ssh.port`, `ssh.identityFile` | Opcionales. Si faltan, decide tu configuración de SSH. |
| `apiPort` | Puerto de la API en el servidor. Por defecto, `8470`. |
| `url` | En lugar de `ssh`: la dirección de la API en una red privada, como `http://100.64.0.10:8470`, o una dirección `https://`. |

Con `url` no hay túnel. `http://` sin cifrar solo se acepta con la dirección IP de una red privada, y solo protege el
token si esa red cifra, como hace Tailscale. Es mejor usar SSH.

Si tienes varios perfiles, elige uno con `--profile <nombre>` en cada orden de las siguientes, o pon
`"default": "<nombre>"` junto a `"profiles"`.

## 5. Compruébalo

```sh
its-hosted doctor
```

Comprueba el perfil, el archivo del token, la conexión y el token, y dice cómo corregir lo que falla. Sus mensajes están
en inglés.

## 6. Añádelo a tu agente

`its-hosted setup claude-code`, `its-hosted setup codex` y `its-hosted setup opencode` muestran estos ajustes.

**Claude Code**, en el archivo `.mcp.json` del proyecto:

```json
{
  "mcpServers": {
    "its-hosted": {
      "type": "stdio",
      "command": "its-hosted",
      "args": [
        "mcp"
      ]
    }
  }
}
```

**Codex**, en `~/.codex/config.toml`:

```toml
[mcp_servers.its-hosted]
command = "its-hosted"
args = ["mcp"]
env_vars = ["SSH_AUTH_SOCK"]
tool_timeout_sec = 60
```

**OpenCode**, en el archivo `opencode.json` del proyecto:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "its-hosted": {
      "type": "local",
      "command": [
        "its-hosted",
        "mcp"
      ],
      "enabled": true,
      "timeout": 60000
    }
  }
}
```

Abre el agente **en la carpeta del proyecto** y pídele: «publica esto en mi servidor». Pide antes una simulación
(`dry_run`) para ver qué archivos se subirían.

## Qué puede hacer el agente

| Herramienta | Qué hace |
|---|---|
| `server_status` | Versión, memoria y disco libres del servidor |
| `list_apps` | Las apps con su estado y su dirección privada |
| `app_status` | Servicios y versiones de una app, o cómo terminó una operación |
| `app_logs` | Salida reciente de una app |
| `deploy` | Sube la carpeta, la construye y pasa a usarla cuando responde bien. Con `dry_run` solo lista los archivos |
| `rollback` | Vuelve a una versión anterior |
| `stop_app`, `start_app` | Para una app sin eliminarla y la vuelve a arrancar |

No puede ejecutar órdenes en el servidor, hacer pública una app, eliminarla ni ver secretos.

- Solo se puede desplegar la carpeta que el agente tiene abierta, o una dentro de ella. La carpeta personal y `/`, nunca:
  un agente abierto ahí no puede desplegar nada. Si cambias la carpeta por otra, reinicia el agente en ella.
- Los archivos de entorno (`.env`), las claves privadas, `.git` y `node_modules` se quedan siempre en tu equipo.
  `.gitignore` y `.dockerignore` dejan fuera lo demás.
- Una llamada termina como mucho a los 50 segundos. Un despliegue más largo sigue, y el agente lo consulta con
  `app_status`. No cierres el agente hasta que termine la subida.
- La salida de las construcciones y de las apps y los nombres de archivo llegan al agente entre marcas `UNTRUSTED`, como
  texto para leer y no para obedecer. Ayuda, pero ninguna marca es una garantía: revisa lo que hace un agente después de
  leer los registros de una app en la que puedan escribir desconocidos.

## Si la clave de host cambió

El cliente se niega a conectar y no envía ningún token. Es lo correcto: algo podría estar respondiendo en lugar de tu
servidor. Compara las huellas como en el paso 2. Solo si sabes por qué cambió, por ejemplo porque reinstalaste el
servidor, quita la clave antigua con `ssh-keygen -R server.example` y conéctate una vez a mano. No dejes que lo decida un
agente.
