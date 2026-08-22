//! Captura o áudio de um processo específico do Windows.
//!
//! É a peça que o navegador não alcança e a razão de o Concord ter um app
//! desktop. O Windows expõe, desde a versão 2004, uma captura de laço restrita
//! a um processo e seus filhos — a mesma que o Discord usa para pegar o som de
//! um jogo sem levar junto a conversa de voz.
//!
//! Roda como programa separado, e não como módulo acoplado ao Electron, por um
//! motivo prático: assim dá para testar sozinho, sem nada em volta.
//!
//!     concord-audio.exe --hwnd 123456 > som.raw
//!     concord-audio.exe --pid 4242 --probe
//!
//! A saída padrão recebe PCM cru: 48 kHz, 2 canais, float de 32 bits, little
//! endian. Diagnóstico e erros vão para a saída de erro, em JSON, uma linha por
//! evento — para que quem consome nunca precise separar um do outro.

use std::collections::VecDeque;
use std::io::{self, Write};

use wasapi::{
    initialize_mta, AudioClient, Direction, SampleType, StreamMode, WaveFormat,
};

const SAMPLE_RATE: usize = 48_000;
const CHANNELS: usize = 2;
const BITS: usize = 32;

/// Quanto o Windows guarda antes de nos acordar. Meio buffer de latência é o
/// bastante para não picotar, e curto o suficiente para o som não atrasar.
const BUFFER_DURATION_HNS: i64 = 300_000; // 30 ms em unidades de 100 ns

#[link(name = "user32")]
extern "system" {
    fn GetWindowThreadProcessId(hwnd: isize, process_id: *mut u32) -> u32;
}

struct Options {
    pid: Option<u32>,
    hwnd: Option<isize>,
    include_tree: bool,
    probe: bool,
}

fn parse_args() -> Result<Options, String> {
    let mut options = Options {
        pid: None,
        hwnd: None,
        // Jogos e navegadores tocam áudio a partir de processos filhos, então
        // incluir a árvore é o padrão útil.
        include_tree: true,
        probe: false,
    };

    let mut args = std::env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--pid" => {
                let value = args.next().ok_or("--pid exige um número")?;
                options.pid = Some(value.parse().map_err(|_| "--pid inválido")?);
            }
            "--hwnd" => {
                let value = args.next().ok_or("--hwnd exige um número")?;
                options.hwnd = Some(value.parse().map_err(|_| "--hwnd inválido")?);
            }
            "--no-tree" => options.include_tree = false,
            "--probe" => options.probe = true,
            "--help" | "-h" => {
                println!(
                    "concord-audio — captura o áudio de um processo\n\n\
                     Uso:\n  \
                     concord-audio --hwnd <handle> [--no-tree]\n  \
                     concord-audio --pid <pid> [--no-tree]\n  \
                     concord-audio --hwnd <handle> --probe\n\n\
                     Saída padrão: PCM cru, 48000 Hz, 2 canais, float 32 bits."
                );
                std::process::exit(0);
            }
            outro => return Err(format!("argumento desconhecido: {outro}")),
        }
    }

    if options.pid.is_none() && options.hwnd.is_none() {
        return Err("informe --pid ou --hwnd".into());
    }

    Ok(options)
}

/// O Electron identifica janelas pelo handle; o WASAPI quer o processo.
fn pid_from_hwnd(hwnd: isize) -> Result<u32, String> {
    let mut pid: u32 = 0;
    let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };

    if thread == 0 || pid == 0 {
        return Err(format!("janela {hwnd} não existe mais"));
    }

    Ok(pid)
}

fn report(event: &str, detail: &str) {
    eprintln!(r#"{{"evento":"{event}","detalhe":"{detail}"}}"#);
}

fn run(options: Options) -> Result<(), String> {
    let pid = match options.pid {
        Some(pid) => pid,
        None => pid_from_hwnd(options.hwnd.unwrap())?,
    };

    if options.probe {
        println!(
            r#"{{"pid":{pid},"sampleRate":{SAMPLE_RATE},"channels":{CHANNELS},"format":"f32le"}}"#
        );
        return Ok(());
    }

    initialize_mta().ok().map_err(|e| format!("COM não inicializou: {e:?}"))?;

    let mut client = AudioClient::new_application_loopback_client(pid, options.include_tree)
        .map_err(|e| format!("processo {pid} não pôde ser capturado: {e:?}"))?;

    // Para captura de processo o WASAPI não sabe informar o formato da mistura
    // — GetMixFormat responde E_NOTIMPL. Ditamos o formato e ele converte.
    let format = WaveFormat::new(BITS, BITS, &SampleType::Float, SAMPLE_RATE, CHANNELS, None);

    client
        .initialize_client(
            &format,
            &Direction::Capture,
            &StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: BUFFER_DURATION_HNS,
            },
        )
        .map_err(|e| format!("não foi possível abrir a captura: {e:?}"))?;

    let event = client
        .set_get_eventhandle()
        .map_err(|e| format!("sem evento de captura: {e:?}"))?;

    let capture = client
        .get_audiocaptureclient()
        .map_err(|e| format!("sem cliente de captura: {e:?}"))?;

    client
        .start_stream()
        .map_err(|e| format!("a captura não começou: {e:?}"))?;

    report("capturando", &format!("pid {pid}"));

    let mut queue: VecDeque<u8> = VecDeque::new();
    let mut stdout = io::stdout().lock();

    loop {
        if event.wait_for_event(1000).is_err() {
            // Silêncio prolongado não é falha: um jogo pausado simplesmente não
            // rende áudio. Seguir esperando é o comportamento certo.
            continue;
        }

        capture
            .read_from_device_to_deque(&mut queue)
            .map_err(|e| format!("leitura falhou: {e:?}"))?;

        // VecDeque pode estar partido em dois trechos; os dois vão para a saída.
        let (frente, tras) = queue.as_slices();

        if stdout.write_all(frente).is_err() || stdout.write_all(tras).is_err() {
            // Quem consome fechou o cano: é assim que este programa termina.
            report("encerrado", "saída fechada");
            return Ok(());
        }

        stdout.flush().ok();
        queue.clear();
    }
}

fn main() {
    let options = match parse_args() {
        Ok(options) => options,
        Err(erro) => {
            report("erro", &erro);
            std::process::exit(2);
        }
    };

    if let Err(erro) = run(options) {
        report("erro", &erro);
        std::process::exit(1);
    }
}
