# Despliegue

[English](README.md)

`compose.yaml` ejecuta el servidor de It's Hosted y su pasarela Caddy. Necesitas Linux con Docker Engine
28 o posterior y su complemento Compose. Hasta que exista el instalador (hito 2), construye la imagen del servidor desde
un clon de este repositorio:

```sh
docker build -f deploy/Dockerfile -t its-hosted/server:dev .
docker compose -f deploy/compose.yaml up -d
```

## Direcciones privadas

Cada app recibe un puerto privado que no cambia entre despliegues. Solo se publica en `ITS_HOSTED_PRIVATE_BIND`.
Abre `http://<ITS_HOSTED_PRIVATE_BIND>:<puerto>/` desde un equipo que llegue a esa dirección. No hacen falta DNS ni
certificados.

## Abrir el panel

El panel es el lugar donde tú, como propietario, ves el servidor, los tokens y el registro de auditoría. Está en
`http://<ITS_HOSTED_PRIVATE_BIND>:8471/`.

1. Obtén un código en el servidor. Sirve una sola vez, durante 15 minutos:

   ```sh
   docker compose -f deploy/compose.yaml exec server its-hosted-admin owner setup
   ```

2. Abre el panel, elige «¿Es la primera vez, o has olvidado la contraseña?» y escribe el código y una contraseña de 12
   caracteres o más.

Con el valor por defecto de `ITS_HOSTED_PRIVATE_BIND`, solo el propio servidor puede abrir esa dirección. Desde tu
ordenador, usa SSH con tu propia cuenta, no con la que usan tus agentes para conectarse, y después abre
`http://127.0.0.1:8471/`:

```sh
ssh -L 8471:127.0.0.1:8471 usuario@servidor
```

- **El panel usa HTTP sin cifrar.** SSH y Tailscale cifran la conexión. En una LAN normal, otras personas de la misma red
  podrían leer tu contraseña, así que usa una de esas dos opciones.
- ¿Has olvidado la contraseña? Obtén un código nuevo y úsalo igual. Eso cierra todas tus sesiones.
- Tras 5 contraseñas incorrectas desde una dirección, el panel la hace esperar: 1 minuto al principio y hasta 15. Por SSH,
  o con una dirección de loopback, todos tienen la misma dirección y comparten la espera. Un código nuevo termina todas
  las esperas al momento.
- Tu sesión pertenece a una pestaña. Termina cuando cierras la pestaña, tras 12 horas sin uso y a los 7 días.
- Quien tenga acceso de root o a Docker en el servidor puede crear un código y convertirse así en el propietario. A un
  agente que se ejecute ahí con esos permisos no lo limita nada de esto.

## Ajustes

Defínelos en el entorno o en un archivo de entorno junto a `compose.yaml`. Todos tienen un valor por defecto.

| Variable | Por defecto | Significado |
|---|---|---|
| `ITS_HOSTED_PRIVATE_BIND` | `127.0.0.1` | Dirección donde se publican los puertos privados. Suele ser una dirección IPv4 LAN o de Tailscale del servidor. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_PRIVATE_PORTS` | `20000-20099` | Rango de puertos privados, como mucho 1000. Cambiarlo obliga a reiniciar la pasarela y el servidor. Al arrancar, las apps fuera del nuevo rango pasan a puertos libres dentro de él; si no hay suficientes, el servidor no arranca y no mueve ninguna. |
| `ITS_HOSTED_APPS_MEMORY_MIB` | tres cuartos de la memoria del equipo | Memoria, en MiB, que pueden usar juntos los contenedores de todas las apps. |
| `ITS_HOSTED_API_PORT` | `8470` | Puerto de la API en `127.0.0.1` del servidor. |
| `ITS_HOSTED_PANEL_PORT` | `8471` | Puerto del panel en `ITS_HOSTED_PRIVATE_BIND`. Debe estar fuera del rango de puertos privados y no puede ser `8470`. |
| `ITS_HOSTED_EDGE_SUBNET` | `10.237.10.0/24` | Subred de la red `edge` (escuchas publicadas de la pasarela). |
| `ITS_HOSTED_CONTROL_SUBNET` | `10.237.11.0/24` | Subred de la red `control` (servidor y escucha de sondeos). |
| `ITS_HOSTED_GATEWAY_EDGE_ADDRESS` | `10.237.10.2` | Dirección de la pasarela en `edge`. Debe estar dentro de la subred edge. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_GATEWAY_CONTROL_ADDRESS` | `10.237.11.2` | Dirección de la pasarela en `control`. Debe estar dentro de la subred control. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_SERVER_CONTROL_ADDRESS` | `10.237.11.3` | Dirección del servidor en `control`, donde la pasarela encuentra el panel. Debe estar dentro de la subred control. Se rechazan `0.0.0.0` y `::`. |
| `ITS_HOSTED_SERVER_IMAGE` | `its-hosted/server:dev` | Imagen del servidor. |

Cambia las subredes solo si chocan con una red que ya usas.

## Despliegues y vueltas atrás

- Un despliegue construye una versión nueva y la arranca junto a la actual. La versión nueva solo recibe el tráfico
  cuando todos sus servicios responden bien. Si algo falla, se elimina y la versión actual sigue sirviendo.
- **Las dos versiones funcionan a la vez durante un rato corto**, y las dos necesitan memoria. Si no caben en
  `ITS_HOSTED_APPS_MEMORY_MIB`, el despliegue se rechaza y no cambia nada.
- Si tu app usa una base de datos externa, las dos versiones pueden usarla en el mismo momento. Haz que cada versión
  funcione con los datos de la anterior. Por ejemplo, añade una columna en un despliegue y deja de usar la antigua en
  otro posterior.
- **Los datos escritos dentro de un contenedor se pierden en cada despliegue y vuelta atrás.** Guárdalos en un servicio
  fuera de la app.
- Un servicio con ruta, o con puerto y ruta de salud, debe responder por HTTP. Cualquier otro servicio debe seguir en
  marcha.
- Se conservan las últimas 5 versiones correctas. Una vuelta atrás arranca de nuevo una de ellas, con sus imágenes y su
  configuración, y pasa las mismas comprobaciones. No deshace los cambios en una base de datos externa.
- Una app parada sigue parada cuando el servidor se reinicia, y conserva su dirección.
- Un contenedor que se para tiene 5 segundos para terminar por sí mismo. Después Docker lo termina.
- El servidor de It's Hosted se para en unos segundos. Solo espera más mientras Docker sigue haciendo un cambio, hasta los
  2 minutos de `stop_grace_period`. No lo mates antes: el siguiente servidor podría arrancar antes de que el cambio esté
  hecho.

## Eliminar una app

Los clientes no pueden eliminar apps. Usa la CLI de administración dentro del servidor en marcha y repite el
nombre de la app:

```sh
docker compose -f deploy/compose.yaml exec server its-hosted-admin app delete blog --confirm blog
```

Esto elimina sus contenedores, redes, imágenes, versiones y dirección privada. No se puede deshacer. El registro de
auditoría conserva la eliminación.

## Cómo se aísla la pasarela

- La pasarela enlaza sus escuchas a sus propias direcciones en `edge` y `control`, nunca a todas las interfaces. Se une a
  la red de cada versión para llegar a sus servicios, pero ahí no escucha nada. Así, una app no puede llegar a otra
  app, a la escucha de sondeos ni al servidor a través de la pasarela.
- Su API de administración es un socket Unix en un volumen que solo montan el servidor y la pasarela.
- El servidor carga la configuración completa de la pasarela al arrancar y la comprueba cada 10 segundos. Si la
  pasarela se reinicia vacía, el servidor vuelve a cargar las rutas de todas las apps en marcha. Si el contenedor de la
  pasarela se vuelve a crear, por ejemplo tras cambiar `ITS_HOSTED_PRIVATE_PORTS`, antes lo une de nuevo a las redes de
  esas versiones.
- El registro de la pasarela omite las peticiones fallidas y los errores del proxy, porque sus direcciones y cabeceras
  pueden llevar secretos.
- Cuando `ITS_HOSTED_PRIVATE_BIND` es una dirección LAN o de Tailscale, las apps también podrían llegar a ella. Docker
  pasa su tráfico por su NAT, así que llega a la pasarela desde la dirección propia de la red `edge`. La pasarela
  cierra sin respuesta toda conexión que venga de la subred edge, mientras que los equipos de la LAN o de la tailnet
  conservan su dirección y reciben respuesta. Con una dirección IPv6, Docker reenviaría a todos los clientes desde esa
  dirección y no se serviría nada: el servidor no arranca con una dirección IPv6 distinta de `::1`. Usa una dirección
  IPv4.
