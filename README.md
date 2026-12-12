# Agente de Bobitap

Se queda encendido en un ordenador junto a tu impresora (una Raspberry Pi, un
servidor, el mismo equipo donde corre OctoPrint). Resta el filamento de tus
bobinas y te deja ver la impresión desde el móvil o la web estés donde estés.

De la impresora **solo lee**. No pausa, no mueve ni cambia nada.

Necesita Node 18 o posterior. No tiene dependencias.

## Instalar

```bash
curl -fsSLO https://bobitap.capotis.com/bobitap-agent.mjs
node bobitap-agent.mjs arrancar
```

La terminal muestra la dirección de tu servidor con el puerto, por ejemplo
`http://192.168.1.50:47615`. No hay clave que copiar: ábrela desde el navegador
de tu móvil u ordenador (misma red) y sigue los dos pasos:

1. **Cuenta:** en la app o la web de Bobitap, entra en «Imprimiendo», pulsa
   «Vincular un servidor» y escribe el código.
2. **Impresora:** elige el tipo y su dirección. Con OctoPrint, deja la clave
   vacía y acepta el permiso en su página.

La página se queda con **el primer navegador** que la abre, y solo se estrena
desde la red de casa. Para abrirla desde otro: `node bobitap-agent.mjs acceso`.

## Sin navegador

```bash
node bobitap-agent.mjs vincular ABCD-EFGH
node bobitap-agent.mjs impresora octoprint 127.0.0.1:5000
node bobitap-agent.mjs arrancar
```

## Que arranque solo

Con [pm2](https://pm2.keymetrics.io):

```bash
sudo npm install -g pm2
pm2 start bobitap-agent.mjs --name bobitap-agent -- arrancar
pm2 save
pm2 startup
```

`pm2 startup` escribe una línea que empieza por `sudo`: cópiala y ejecútala.

## Ajustes

| Variable | Por defecto | Para qué |
|---|---|---|
| `BOBITAP_PORT` | `47615` | Puerto de la página de estado |
| `BOBITAP_HOST` | `0.0.0.0` | Pon `127.0.0.1` para que solo se vea desde el propio equipo |
| `BOBITAP_HOME` | `~/.bobitap-agent` | Dónde guarda su configuración y sus llaves |

No abras ese puerto a internet: no hace falta, el agente ya envía los datos a tu
cuenta.

Bambu Lab todavía no funciona con el agente; usa la app de ordenador.
